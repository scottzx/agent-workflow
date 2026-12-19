import { useEffect, useRef, useState } from 'preact/hooks';
import { acpWorkflowService } from './api';
import { companionRoleLabel, gateStageLabel, stageFilterLabel, stageLabel } from './glossary';
import { navigateWorkflow, parseAcpWorkflowHash } from './model';
import { parseWorkflowBlueprint, type WorkflowV2SessionView, type WorkflowV2StepView } from './step-viz';
import type {
    AcpWorkflowDetail,
    AcpWorkflowList,
    AcpWorkflowRecord,
    AcpWorkflowRelatedJob,
    AcpWorkflowVersionEntry,
} from './types';
import { EmptyState, ErrorState, InfoHint, Status, date, language, text } from './ui';
import {
    filterWorkflows,
    summarizeWorkflowVersions,
    workflowErrorMessage,
    type WorkflowStageFilter,
} from './workflows-model';

const STAGES: WorkflowStageFilter[] = ['all', 'formal', 'trial'];

/** The hash is the only routing state: a deep link from the agent page opens the same detail here. */
function useWorkflowRoute(): string | undefined {
    const read = () => parseAcpWorkflowHash(location.hash)?.workflowId;
    const [workflowId, setWorkflowId] = useState(read);
    useEffect(() => {
        const sync = () => setWorkflowId(read());
        window.addEventListener('hashchange', sync);
        return () => window.removeEventListener('hashchange', sync);
    }, []);
    return workflowId;
}

/** A stage badge, shared by the list row, the detail header and every stored snapshot. */
function StageBadge({ stage }: { stage: string }) {
    return <span class={`acp-workflow-stage is-${stage}`}>{stageLabel(stage, language)}</span>;
}

function shortDigest(digest: string): string {
    return digest.slice(0, 12);
}

function gitVersionLine(version: AcpWorkflowRecord['gitVersion']): string {
    const commit = version.commit ? version.commit.slice(0, 12) : text('尚无提交', 'No commit');
    return `${commit} · ${version.dirty ? text('工作区有未提交改动', 'Uncommitted changes') : text('工作区干净', 'Clean')}`;
}

function actorLine(entry: AcpWorkflowVersionEntry): string {
    const actor = entry.createdBy;
    const who = actor.id ? `${actor.kind} · ${actor.id}` : actor.kind;
    return actor.via ? `${who} (${actor.via})` : who;
}

function StepCard({ step, index }: { step: WorkflowV2StepView; index: number }) {
    return (
        <li class={`acp-workflow-step${step.humanGate ? ' is-human-gate' : ' is-auto-pass'}`}>
            <header>
                <span class="acp-workflow-step-index">{index + 1}</span>
                <strong>{step.title || step.id || text('未命名步骤', 'Untitled step')}</strong>
                <code>{step.id}</code>
                <span class="acp-workflow-step-kind">
                    {step.humanGate ? text('人工关口', 'Human gate') : text('自动放行', 'Auto-pass')}
                </span>
            </header>
            <dl class="acp-workflow-step-facts">
                {step.dependsOn.length > 0 && (
                    <div>
                        <dt>{text('依赖', 'Depends on')}</dt>
                        <dd>{step.dependsOn.join(' · ')}</dd>
                    </div>
                )}
                {step.injectArtifactsFrom.length > 0 && (
                    <div>
                        <dt>{text('产物注入', 'Inject artifacts from')}</dt>
                        <dd>{step.injectArtifactsFrom.join(' · ')}</dd>
                    </div>
                )}
                {step.hasScript && (
                    <div>
                        <dt>{gateStageLabel('script', language)}</dt>
                        <dd>{step.scriptChecks.length > 0 ? step.scriptChecks.join(' · ') : text('已声明', 'Declared')}</dd>
                    </div>
                )}
                {step.hasChecklist && (
                    <div>
                        <dt>{gateStageLabel('checklist', language)}</dt>
                        <dd>{step.checklistRefs.length > 0 ? step.checklistRefs.join(' · ') : text('已声明', 'Declared')}</dd>
                    </div>
                )}
                {step.hasRubric && (
                    <div>
                        <dt>{gateStageLabel('rubric', language)}</dt>
                        <dd>
                            {step.rubricEnforcement === 'block'
                                ? text('不过即打回（强制）', 'Blocking on failure')
                                : text('只记录不阻断（观察）', 'Recorded only (observe)')}
                        </dd>
                    </div>
                )}
            </dl>
        </li>
    );
}

function SessionCard({ slot }: { slot: WorkflowV2SessionView }) {
    const facts = [
        slot.roleId ? `${text('角色', 'Role')} ${slot.roleId}` : '',
        slot.routingProfile ? `${text('路由', 'Routing')} ${slot.routingProfile}` : '',
        slot.blind === undefined ? '' : `${text('盲审', 'Blind')} ${slot.blind ? text('是', 'yes') : text('否', 'no')}`,
        slot.provider || slot.model ? `${text('模型', 'Model')} ${[slot.provider, slot.model].filter(Boolean).join('/')}` : '',
        slot.rubricPath ? `${text('评分表', 'Rubric')} ${slot.rubricPath}` : '',
    ].filter(Boolean);
    return (
        <li class="acp-workflow-session">
            <strong>{companionRoleLabel(slot.role, language)}</strong>
            <small>{facts.length > 0 ? facts.join(' · ') : text('未声明额外槽位参数', 'No extra slot settings')}</small>
        </li>
    );
}

function Blueprint({ record }: { record: AcpWorkflowRecord }) {
    const blueprint = parseWorkflowBlueprint(record.workflow);
    if (blueprint.kind === 'none') {
        return <p class="acp-muted">{text('这份文件没有可显示的关键控制节点。', 'This file has no control nodes to display.')}</p>;
    }
    if (blueprint.kind === 'v1') {
        return (
            <>
                <p class="acp-muted">
                    {text(
                        '这是旧版一轮检查图（v1）。一等工作流应声明 schemaVersion: 2 的步骤链。',
                        'This is a legacy one-round check graph (v1). A first-class workflow should declare a schemaVersion: 2 step chain.'
                    )}
                </p>
                <ul class="acp-workflow-steps">
                    {blueprint.nodes.map((node, index) => (
                        <li key={`${node.id}-${index}`} class="acp-workflow-step is-auto-pass">
                            <header>
                                <span class="acp-workflow-step-index">{index + 1}</span>
                                <strong>{node.id}</strong>
                                <code>{node.type ?? 'node'}</code>
                            </header>
                            {node.dependsOn?.length ? (
                                <dl class="acp-workflow-step-facts">
                                    <div>
                                        <dt>{text('依赖', 'Depends on')}</dt>
                                        <dd>{node.dependsOn.join(' · ')}</dd>
                                    </div>
                                </dl>
                            ) : null}
                        </li>
                    ))}
                </ul>
            </>
        );
    }
    return (
        <>
            <p class="acp-workflow-blueprint-summary">
                {text('总步数', 'Steps')} {blueprint.totalSteps} · {text('人工关口', 'Human gates')} {blueprint.humanGateCount} ·{' '}
                {text('自动放行', 'Auto-pass')} {blueprint.autoPassCount}
            </p>
            {blueprint.sessions.length > 0 && (
                <>
                    <h4>{text('伴生会话槽位', 'Companion session slots')}</h4>
                    <ul class="acp-workflow-sessions">
                        {blueprint.sessions.map(slot => (
                            <SessionCard key={slot.role} slot={slot} />
                        ))}
                    </ul>
                </>
            )}
            <h4>{text('步骤与关口', 'Steps and gates')}</h4>
            <ol class="acp-workflow-steps">
                {blueprint.steps.map((step, index) => (
                    <StepCard key={`${step.id}-${index}`} step={step} index={index} />
                ))}
            </ol>
        </>
    );
}

function RelatedJob({ job, currentDigest, onOpenTask }: { job: AcpWorkflowRelatedJob; currentDigest: string; onOpenTask: (jobId: string) => void }) {
    const digest = job.workflowRef?.digest ?? '';
    const historic = Boolean(digest) && digest !== currentDigest;
    return (
        <li class="acp-workflow-job">
            <button type="button" class="acp-link" onClick={() => onOpenTask(job.jobId)}>
                {job.title || job.jobId}
            </button>
            <small>{job.jobId}</small>
            <Status value={job.executionStatus} />
            {digest && (
                <code class="acp-workflow-job-digest">
                    {shortDigest(digest)}
                    {historic && <span class="acp-workflow-job-historic">{text('历史版本', 'Historic version')}</span>}
                </code>
            )}
            <small>{job.currentStepId ? `${text('当前步骤', 'Step')} ${job.currentStepId}` : '—'}</small>
            <time class="acp-nums">{date(job.updatedAt)}</time>
        </li>
    );
}

function VersionPanel({
    detail,
    onChanged,
    onNotice,
}: {
    detail: AcpWorkflowDetail;
    /** Called with the gateway's fresh projection so the panel never acts on stale bytes. */
    onChanged: (next: AcpWorkflowDetail) => void;
    onNotice: (message: string) => void;
}) {
    const record = detail.workflow;
    const summary = summarizeWorkflowVersions(record);
    const [evidence, setEvidence] = useState('');
    const [reasons, setReasons] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState('');

    const run = async (work: () => Promise<AcpWorkflowDetail>) => {
        setBusy(true);
        setFailure('');
        try {
            onChanged(await work());
        } catch (error) {
            setFailure(workflowErrorMessage(error, language));
        } finally {
            setBusy(false);
        }
    };

    const history = [...record.lifecycle.versions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return (
        <section class="acp-workflow-version-panel">
            <h4>{text('版本治理', 'Version governance')}</h4>
            <p class="acp-muted">
                {text(
                    '版本治理只由人在这个页面操作：升为正式版发布当前磁盘字节；回滚只移动正式版指针，不会覆盖磁盘源码文件。',
                    'Version decisions happen only in this page, by a person: promoting publishes the current file bytes; rolling back only moves the production pointer and never overwrites the file on disk.'
                )}
            </p>
            <form
                class="acp-workflow-promote"
                onSubmit={event => {
                    event.preventDefault();
                    void run(async () => {
                        const next = await acpWorkflowService.promote(record.workflowId, evidence.trim() ? { evidence: evidence.trim() } : {});
                        setEvidence('');
                        onNotice(text('已把当前磁盘版本升为正式版。', 'The current file bytes are now the production version.'));
                        return next;
                    });
                }}
            >
                <label>
                    {text('发布依据（可选）', 'Evidence (optional)')}
                    <input value={evidence} onInput={event => setEvidence(event.currentTarget.value)} placeholder={text('例如：人工验收通过', 'e.g. accepted in manual review')} />
                </label>
                <button type="submit" class="acp-button acp-primary" disabled={busy || summary.isDiskFormal}>
                    {text('升为正式版', 'Promote to Production')}
                </button>
                {summary.isDiskFormal && <small class="acp-muted">{text('当前磁盘版本已是正式版。', 'The current file bytes are already the production version.')}</small>}
            </form>
            {failure && (
                <p class="acp-decision-error" role="alert">
                    {failure}
                </p>
            )}

            <h5>{text('版本快照历史', 'Version snapshots')}</h5>
            {history.length === 0 && <p class="acp-muted">{text('还没有任何版本快照。', 'No version snapshots yet.')}</p>}
            <ul class="acp-workflow-versions">
                {history.map(entry => (
                    <li key={entry.versionId} class="acp-workflow-version">
                        <div class="acp-workflow-version-head">
                            <strong>{entry.versionId}</strong>
                            <StageBadge stage={entry.lifecycle} />
                            {entry.version && <small>v{entry.version}</small>}
                            <code>{shortDigest(entry.digest)}</code>
                            {entry.digest === record.lifecycle.formalDigest && (
                                <span class="acp-workflow-version-mark">{text('当前正式版', 'Current production')}</span>
                            )}
                            {entry.digest === record.digest && (
                                <span class="acp-workflow-version-mark">{text('当前磁盘', 'Current file')}</span>
                            )}
                        </div>
                        <small class="acp-muted">
                            {date(entry.createdAt)} · {actorLine(entry)}
                        </small>
                        {entry.evidence && <p class="acp-muted">{entry.evidence}</p>}
                    </li>
                ))}
            </ul>

            <h5>{text('回滚正式版', 'Roll back production')}</h5>
            <p class="acp-muted">
                {text(
                    '回滚只移动正式版指针，不会覆盖磁盘源码文件；仓库仍是这些字节的唯一真源。',
                    'A rollback only moves the production pointer; it never overwrites the file on disk, which stays the single source of truth.'
                )}
            </p>
            {summary.rollbackCandidates.length === 0 && (
                <p class="acp-muted">{text('没有可回滚的历史正式版快照。', 'No earlier production snapshot to roll back to.')}</p>
            )}
            <ul class="acp-workflow-rollbacks">
                {summary.rollbackCandidates.map(entry => (
                    <li key={entry.versionId} class="acp-workflow-rollback">
                        <div class="acp-workflow-version-head">
                            <strong>{entry.versionId}</strong>
                            <code>{shortDigest(entry.digest)}</code>
                            <small class="acp-muted">{date(entry.createdAt)}</small>
                        </div>
                        <form
                            onSubmit={event => {
                                event.preventDefault();
                                const reason = (reasons[entry.digest] ?? '').trim();
                                if (!reason) return;
                                void run(async () => {
                                    const next = await acpWorkflowService.rollback(record.workflowId, { targetDigest: entry.digest, reason });
                                    setReasons(current => ({ ...current, [entry.digest]: '' }));
                                    onNotice(text('正式版指针已回滚到选中的快照。', 'The production pointer was rolled back to the selected snapshot.'));
                                    return next;
                                });
                            }}
                        >
                            <input
                                value={reasons[entry.digest] ?? ''}
                                placeholder={text('回滚原因（必填）', 'Reason for the rollback (required)')}
                                onInput={event => {
                                    const value = event.currentTarget.value;
                                    setReasons(current => ({ ...current, [entry.digest]: value }));
                                }}
                            />
                            <button type="submit" class="acp-button" disabled={busy || !(reasons[entry.digest] ?? '').trim()}>
                                {text('回滚正式版', 'Roll back production')}
                            </button>
                        </form>
                    </li>
                ))}
            </ul>
        </section>
    );
}

/** First-class workflows: what exists under `.1agents/workflows`, what it declares, and who published which bytes. */
export function WorkflowsModule({
    refreshKey,
    onOpenTask,
}: {
    refreshKey: number;
    onOpenTask: (jobId: string) => void;
}) {
    const selectedId = useWorkflowRoute();
    const [list, setList] = useState<AcpWorkflowList | null>(null);
    const [loading, setLoading] = useState(true);
    const [listError, setListError] = useState('');
    const [reload, setReload] = useState(0);
    const [stage, setStage] = useState<WorkflowStageFilter>('all');
    const [query, setQuery] = useState('');
    const [detail, setDetail] = useState<AcpWorkflowDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailError, setDetailError] = useState('');
    const [notice, setNotice] = useState('');
    /** Which workflow the mounted detail belongs to: a refresh keeps it, a different id must not. */
    const detailId = useRef<string | undefined>(undefined);

    useEffect(() => {
        let disposed = false;
        setLoading(true);
        void (async () => {
            try {
                const next = await acpWorkflowService.list();
                if (disposed) return;
                setList(next);
                setListError('');
            } catch (error) {
                if (!disposed) setListError(workflowErrorMessage(error, language));
            } finally {
                if (!disposed) setLoading(false);
            }
        })();
        return () => {
            disposed = true;
        };
    }, [refreshKey, reload]);

    useEffect(() => {
        if (!selectedId) {
            setDetail(null);
            setDetailError('');
            return;
        }
        let disposed = false;
        // Never keep the previous workflow's detail on screen while a different one loads: its promote
        // and rollback forms are bound to that record's workflowId. A plain refresh keeps it visible.
        if (detailId.current !== selectedId) {
            detailId.current = selectedId;
            setDetail(null);
        }
        setDetailError('');
        setDetailLoading(true);
        void (async () => {
            try {
                const next = await acpWorkflowService.get(selectedId);
                if (disposed) return;
                setDetail(next);
                setDetailError('');
            } catch (error) {
                if (!disposed) {
                    setDetail(null);
                    setDetailError(workflowErrorMessage(error, language));
                }
            } finally {
                if (!disposed) setDetailLoading(false);
            }
        })();
        return () => {
            disposed = true;
        };
    }, [selectedId, refreshKey, reload]);

    const rows = filterWorkflows(list?.workflows ?? [], { stage, query });
    const showDetail = Boolean(selectedId);
    // Second guard, at the DOM layer: the effect above clears the old detail on an id change, but the
    // first frame of that change must never mount another workflow's promote/rollback form either.
    const activeDetail = detail && detail.workflow.workflowId === selectedId ? detail : null;

    return (
        <div class="acp-workflow-module">
            <details className="acp-readonly-disclosure">
                <summary>{text('只读视图说明', 'Read-only view notes')}</summary>
                <p class="acp-readonly-disclosure-body">
                    {text(
                        '工作流是一等资产：每个 .1agents/workflows/<workflowId>.json 都有独立摘要与版本历史。这里只读取和做版本治理，不派单、不改源码。',
                        'A workflow is an asset of its own: every .1agents/workflows/<workflowId>.json has its own digest and version history. This page only reads and governs versions; it dispatches nothing and edits no source.'
                    )}
                </p>
            </details>
            <nav class="acp-workbench-views" aria-label={text('工作流阶段', 'Workflow stage')}>
                {STAGES.map(value => (
                    <button key={value} type="button" aria-pressed={stage === value} onClick={() => setStage(value)}>
                        {stageFilterLabel(value, language)}
                        <span class="acp-nums">{value === 'all' ? (list?.workflows.length ?? 0) : (list?.workflows ?? []).filter(workflow => workflow.lifecycle.currentLifecycle === value).length}</span>
                    </button>
                ))}
            </nav>
            <div class={`acp-workflow-layout${showDetail ? ' is-showing-detail' : ''}`}>
                <div class="acp-workflow-list">
                    <label class="acp-workflow-search">
                        <span>{text('搜索', 'Search')}</span>
                        <input
                            value={query}
                            placeholder={text('按名称、ID 或描述筛选', 'Filter by name, id or description')}
                            onInput={event => setQuery(event.currentTarget.value)}
                        />
                    </label>
                    {loading && !list && <p class="acp-muted">{text('正在载入工作流…', 'Loading workflows…')}</p>}
                    {listError && (
                        <ErrorState title={text('工作流读取失败', 'Could not load workflows')} message={listError} onRetry={() => setReload(value => value + 1)} />
                    )}
                    {list && list.errors.length > 0 && (
                        <div class="acp-workflow-warnings" role="status">
                            <strong>{text('部分工作流文件不可用', 'Some workflow files are unusable')}</strong>
                            <ul>
                                {list.errors.map((error, index) => (
                                    <li key={`${error.projectRoot}-${error.workflowId ?? index}`}>
                                        <code>{error.workflowId ?? text('未知文件', 'Unknown file')}</code>
                                        <small>
                                            {error.projectRoot} · {error.message}
                                        </small>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                    {list && rows.length === 0 && !listError && (
                        <EmptyState
                            title={
                                (list.workflows.length ?? 0) === 0
                                    ? text('还没有一等工作流', 'No first-class workflows yet')
                                    : text('当前筛选没有匹配的工作流', 'No workflows match this filter')
                            }
                            description={text(
                                '在仓库的 .1agents/workflows/ 下新增 schemaVersion: 2 的工作流文件后，刷新即可看到。',
                                'Add a schemaVersion: 2 workflow file under .1agents/workflows/ and refresh.'
                            )}
                        />
                    )}
                    {rows.map(workflow => (
                        <button
                            key={workflow.workflowId}
                            type="button"
                            class={`acp-workflow-row${selectedId === workflow.workflowId ? ' is-selected' : ''}`}
                            onClick={() => {
                                setNotice('');
                                navigateWorkflow(workflow.workflowId);
                            }}
                        >
                            <span class="acp-workflow-row-head">
                                <strong>{workflow.name}</strong>
                                <StageBadge stage={workflow.lifecycle.currentLifecycle} />
                            </span>
                            <small>
                                {workflow.workflowId}
                                {workflow.version ? ` · v${workflow.version}` : ''}
                            </small>
                            <small class="acp-workflow-row-meta">
                                {text('步数', 'Steps')} {workflow.summary.totalSteps} · {text('人工关口', 'Human gates')} {workflow.summary.humanGateCount} ·{' '}
                                {text('自动放行', 'Auto-pass')} {workflow.summary.autoPassCount} · {text('关联任务', 'Jobs')} {workflow.jobCount}
                            </small>
                            <code class="acp-workflow-row-digest">{shortDigest(workflow.digest)}</code>
                        </button>
                    ))}
                </div>
                <div class="acp-workflow-detail">
                    {showDetail && (
                        <div class="acp-backbar">
                            <button type="button" class="acp-button" onClick={() => navigateWorkflow(undefined)}>
                                {text('← 返回列表', '← Back to list')}
                            </button>
                        </div>
                    )}
                    {detailLoading && !detail && <p class="acp-muted">{text('正在读取工作流定义…', 'Loading the workflow…')}</p>}
                    {detailError && (
                        <ErrorState title={text('工作流详情读取失败', 'Could not load the workflow')} message={detailError} onRetry={() => setReload(value => value + 1)} />
                    )}
                    {notice && (
                        <p class="acp-decision-message" role="status">
                            {notice}
                        </p>
                    )}
                    {activeDetail && !detailError && (
                        <>
                            <header class="acp-workflow-detail-head">
                                <h3>{activeDetail.workflow.name}</h3>
                                <StageBadge stage={activeDetail.workflow.lifecycle.currentLifecycle} />
                            </header>
                            <dl class="acp-workflow-facts">
                                <div>
                                    <dt>workflowId</dt>
                                    <dd>{activeDetail.workflow.workflowId}</dd>
                                </div>
                                <div>
                                    <dt>{text('版本', 'Version')}</dt>
                                    <dd>{activeDetail.workflow.version ?? '—'}</dd>
                                </div>
                                <div>
                                    <dt>{text('文件', 'File')}</dt>
                                    <dd>{activeDetail.workflow.relativePath}</dd>
                                </div>
                                <div>
                                    <dt>{text('摘要', 'Digest')}</dt>
                                    <dd>
                                        <code>{activeDetail.workflow.digest}</code>
                                    </dd>
                                </div>
                                <div>
                                    <dt>{text('Git 版本', 'Git version')}</dt>
                                    <dd>{gitVersionLine(activeDetail.workflow.gitVersion)}</dd>
                                </div>
                                <div>
                                    <dt>{text('关联任务', 'Related jobs')}</dt>
                                    <dd>{activeDetail.workflow.jobCount}</dd>
                                </div>
                            </dl>
                            {activeDetail.workflow.description && <p>{activeDetail.workflow.description}</p>}
                            {summarizeWorkflowVersions(activeDetail.workflow).hasDivergedFormal && (
                                <p class="acp-workflow-diverged" role="status">
                                    {text(
                                        '当前磁盘文件与已发布的正式版摘要不同，因此这里按试跑版展示；已发布的正式版仍是版本历史里的那一条。',
                                        'The file on disk differs from the published production version, so it is shown as a trial; the published snapshot remains the one in the version history.'
                                    )}
                                </p>
                            )}
                            <section class="acp-workflow-blueprint">
                                <h4>{text('关键控制节点', 'Control nodes')}</h4>
                                <Blueprint record={activeDetail.workflow} />
                            </section>
                            <VersionPanel
                                detail={activeDetail}
                                onChanged={next => {
                                    setDetail(next);
                                    setReload(value => value + 1);
                                }}
                                onNotice={setNotice}
                            />
                            <section class="acp-workflow-related">
                                <h4>{text('关联任务', 'Related jobs')}</h4>
                                {activeDetail.relatedJobs.length === 0 && (
                                    <p class="acp-muted">{text('还没有任务用这份工作流启动过。', 'No job has started from this workflow yet.')}</p>
                                )}
                                <ul class="acp-workflow-jobs">
                                    {activeDetail.relatedJobs.map(job => (
                                        <RelatedJob key={job.jobId} job={job} currentDigest={activeDetail.workflow.digest} onOpenTask={onOpenTask} />
                                    ))}
                                </ul>
                            </section>
                        </>
                    )}
                    {!showDetail && !detailLoading && (
                        <EmptyState
                            title={text('选择一份工作流', 'Pick a workflow')}
                            description={text(
                                '左侧列出本机发现的全部一等工作流。选中后会显示它的控制节点、版本历史与关联任务。',
                                'The left pane lists every first-class workflow this machine found. Selecting one shows its control nodes, version history and related jobs.'
                            )}
                        />
                    )}
                </div>
            </div>
        </div>
    );
}
