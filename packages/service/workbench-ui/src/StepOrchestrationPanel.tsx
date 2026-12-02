import { Fragment } from 'preact';
import { useState } from 'preact/hooks';
import { acpTaskService } from './api';
import {
    blockedReasonLabel,
    companionRoleLabel,
    gateStageLabel,
    stepStatusLabel,
} from './glossary';
import type {
    AcpCompanionRole,
    AcpCompanionSessionRef,
    AcpFrozenArtifact,
    AcpStepGateReceipts,
    AcpStepGates,
    AcpStepRecord,
    AcpTaskDetail,
} from './types';
import { canResetBlockedSession, buildResetSessionRequest } from './step-actions';
import { collectPreviewableArtifactPaths, hasPreviewableArtifact, summarizeStepControlNodes } from './step-viz';
import { safeArtifactUrl } from './model';
import type { ArtifactRef } from './Preview';
import { date, duration, language, text } from './ui';

const shortDigest = (digest?: string) => (digest ? digest.slice(0, 12) : '—');
const STATUS_ICON: Record<string, string> = {
    passed: '✓', running: '●', checking: '◐', awaiting_approval: '!', blocked: '⛔', locked: '🔒', canceled: '⊘',
};
const ROLE_ORDER: AcpCompanionRole[] = ['executor', 'checker', 'evaluator'];

function sessionStatusLabel(status: AcpCompanionSessionRef['status']): string {
    const map: Record<string, [string, string]> = {
        idle: ['未启用（懒创建）', 'Not started (lazy)'],
        active: ['活跃', 'Active'],
        lost: ['断连', 'Disconnected'],
        closed: ['已关闭', 'Closed'],
    };
    const entry = map[status] ?? ['未启用（懒创建）', 'Not started (lazy)'];
    return text(entry[0], entry[1]);
}

/** One read-only row of a step's three automated gate receipts, plus the human receipt if present. */
function GateReceipts({ receipts }: { receipts: AcpStepGateReceipts }) {
    const rows: { key: string; stage: string; outcome: string; note?: string; warn?: string }[] = [
        { key: 'script', stage: gateStageLabel('script', language), outcome: receipts.script?.outcome ?? 'skipped', note: receipts.script?.note },
        { key: 'checklist', stage: gateStageLabel('checklist', language), outcome: receipts.checklist?.outcome ?? 'skipped', note: receipts.checklist?.note,
            warn: receipts.checklist?.outcome === 'warning' ? text('告警', 'Warning') : undefined },
        { key: 'rubric', stage: gateStageLabel('rubric', language), outcome: receipts.rubric?.outcome ?? 'skipped', note: receipts.rubric?.note,
            warn: receipts.rubricWarning ? text(`observe 告警：${receipts.rubricWarning.message}`, `observe warning: ${receipts.rubricWarning.message}`) : undefined },
    ];
    return (
        <div class="acp-gate-cards">
            {rows.map(row => (
                <div class={`acp-gate-card acp-gate-${row.outcome}`} key={row.key}>
                    <strong>{row.stage}</strong>
                    <span class="acp-gate-outcome">{row.outcome}</span>
                    {row.note && <small class="acp-muted">{row.note}</small>}
                    {row.warn && <small class="acp-gate-warning">⚠ {row.warn}</small>}
                </div>
            ))}
            {receipts.human && (
                <div class="acp-gate-card acp-gate-human">
                    <strong>{text('人工关口', 'Human gate')}</strong>
                    <span class="acp-gate-outcome">{receipts.human.outcome}</span>
                    {receipts.human.note && <small class="acp-muted">{receipts.human.note}</small>}
                </div>
            )}
        </div>
    );
}

function FrozenArtifacts({ artifacts, onOpenFile, onPreviewArtifact, previewablePaths }: {
    artifacts?: AcpFrozenArtifact[];
    onOpenFile?: (path: string) => void;
    onPreviewArtifact?: (artifact: ArtifactRef) => void;
    previewablePaths: Set<string>;
}) {
    if (!artifacts?.length) return <p class="acp-muted">{text('暂无冻结产物', 'No frozen artifacts')}</p>;
    return (
        <ul class="acp-frozen-list">
            {artifacts.map(item => {
                const safeUrl = item.url ? safeArtifactUrl(item.url) : undefined;
                const validDigest = /^[a-f0-9]{64}$/.test(item.digest);
                const canPreview = Boolean(onPreviewArtifact) && (Boolean(safeUrl) || validDigest);
                const ref: ArtifactRef = { path: item.path, url: item.url, mediaType: item.mediaType, sha256: item.digest };
                return (
                    <li key={`${item.path}:${item.digest}`}>
                        <code>{item.path}</code>
                        <span class="acp-muted">digest {shortDigest(item.digest)}{typeof item.size === 'number' ? ` · ${item.size}B` : ''}</span>
                        {canPreview && (
                            <button type="button" class="acp-link acp-frozen-preview" onClick={() => onPreviewArtifact!(ref)}>
                                {text('在线预览', 'Preview')}
                            </button>
                        )}
                        {safeUrl && (
                            <a class="acp-frozen-link" href={safeUrl} target="_blank" rel="noopener noreferrer">
                                {text('打开链接', 'Open link')}
                            </a>
                        )}
                        {!canPreview && onOpenFile && previewablePaths.has(item.path) && (
                            <button type="button" class="acp-link acp-frozen-preview" onClick={() => onOpenFile(item.path)}>
                                {text('预览', 'Preview')}
                            </button>
                        )}
                    </li>
                );
            })}
        </ul>
    );
}

/** A small policy badge: whether this control node waits for a person or passes on its own. */
function StepPolicyTag({ humanGate }: { humanGate: boolean }) {
    return (
        <span class={`acp-step-policy-tag ${humanGate ? 'is-human' : 'is-auto'}`}>
            {humanGate ? text('人工关口', 'Human gate') : text('自动放行', 'Auto-pass')}
        </span>
    );
}

/** The configured gate combination for the selected step, shown right above the three gate results. */
function StepGateCombo({ gates }: { gates: AcpStepGates }) {
    const enforcement = gates.rubric?.enforcement === 'block' ? 'block' : 'observe';
    return (
        <div class="acp-step-gate-combo">
            <span class="acp-muted">{text('本步门阀组合', 'Configured gates')}</span>
            {gates.script && <span class="acp-kind-tag">{gateStageLabel('script', language)}</span>}
            {gates.checklist && <span class="acp-kind-tag">{gateStageLabel('checklist', language)}</span>}
            {gates.rubric && <span class="acp-kind-tag">{gateStageLabel('rubric', language)} ({enforcement})</span>}
            <StepPolicyTag humanGate={gates.humanGate !== false} />
        </div>
    );
}

function CompanionSessions({ sessions }: { sessions?: Partial<Record<AcpCompanionRole, AcpCompanionSessionRef>> }) {
    return (
        <div class="acp-companion-grid">
            {ROLE_ORDER.map(role => {
                const slot = sessions?.[role];
                const usage = slot?.usage;
                // Route/label from real ledger fields only: the backend run (provider / remote) when present,
                // otherwise the frozen target snapshot's targetId or roleId. No fabricated display field.
                const runParts = [slot?.backendRunRef?.provider, slot?.backendRunRef?.remote].filter((part): part is string => Boolean(part));
                const routeTarget = runParts.length ? runParts.join(' / ') : (slot?.targetSnapshot?.targetId ?? slot?.targetSnapshot?.roleId);
                return (
                    <div class={`acp-companion-card${slot ? ` is-${slot.status}` : ''}`} key={role}>
                        <div class="acp-companion-head">
                            <strong>{companionRoleLabel(role, language)}</strong>
                            <span class="acp-muted">{sessionStatusLabel(slot?.status ?? 'idle')}</span>
                        </div>
                        {slot ? (
                            <dl class="acp-companion-facts">
                                <div><dt>sessionId</dt><dd>{slot.sessionId ? slot.sessionId.slice(0, 12) : '—'}</dd></div>
                                {routeTarget && <div><dt>{text('路由 / 目标', 'Route / target')}</dt><dd title={routeTarget}>{routeTarget}</dd></div>}
                                <div><dt>{text('重置次数', 'Reset count')}</dt><dd>{slot.resetCount}</dd></div>
                                {usage?.inputTokens !== undefined && <div><dt>input</dt><dd>{usage.inputTokens}</dd></div>}
                                {usage?.outputTokens !== undefined && <div><dt>output</dt><dd>{usage.outputTokens}</dd></div>}
                                {usage?.elapsedMs !== undefined && <div><dt>{text('耗时', 'Elapsed')}</dt><dd>{duration(usage.elapsedMs)}</dd></div>}
                            </dl>
                        ) : (
                            <p class="acp-muted">{text('未启用（懒创建）', 'Not started (lazy)')}</p>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

/** The step-by-step orchestration panel: progress bar, gate receipts, companion sessions, human actions. */
export function StepOrchestrationPanel({ detail, onReload, onOpenFile, onPreviewArtifact }: {
    detail: AcpTaskDetail;
    onReload: () => void | Promise<void>;
    onOpenFile?: (path: string) => void;
    onPreviewArtifact?: (artifact: ArtifactRef) => void;
}) {
    const orchestration = detail.stepOrchestration!;
    const steps = orchestration.steps;
    const progress = detail.stepProgress;
    const summary = summarizeStepControlNodes(steps);
    const previewablePaths = collectPreviewableArtifactPaths(detail);
    const initialId = orchestration.currentStepId
        ?? progress?.currentStepId
        ?? steps.find(step => ['running', 'checking', 'awaiting_approval', 'blocked'].includes(step.status))?.stepId
        ?? steps[0]?.stepId;
    const [selectedId, setSelectedId] = useState<string | undefined>(initialId);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [note, setNote] = useState('');
    const [confirmRollback, setConfirmRollback] = useState(false);
    const [confirmCancel, setConfirmCancel] = useState(false);
    const [takeoverRevision, setTakeoverRevision] = useState('');
    const [takeoverDigest, setTakeoverDigest] = useState('');
    const [takeoverPath, setTakeoverPath] = useState('');

    const selected: AcpStepRecord | undefined = steps.find(step => step.stepId === selectedId) ?? steps[0];
    const selectedIndex = selected ? steps.indexOf(selected) : 0;

    const run = async (action: () => Promise<AcpTaskDetail>, message: string) => {
        setBusy(true); setError(''); setNotice('');
        try {
            await action();
            setNotice(message);
            setNote(''); setConfirmRollback(false); setConfirmCancel(false);
            // Stay busy until the reload settles, so a second click cannot race the stale pre-decision
            // state and bounce off a 409 while the refreshed detail is still in flight.
            await onReload();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    if (!selected) return null;
    const blocked = selected.status === 'blocked';
    const canRollback = selected.status === 'passed' || selected.status === 'blocked';
    const canReset = canResetBlockedSession(selected);

    return (
        <section class="acp-detail-section acp-step-orchestration">
            <h3>{text('步骤编排', 'Step orchestration')}</h3>
            <div class="acp-step-summary">
                <span class="acp-step-summary-stat">{text(`共 ${summary.total} 个关键控制节点`, `${summary.total} key control nodes`)}</span>
                <span class="acp-step-summary-stat">{text(`已冻结 ${summary.passed}/${summary.total}`, `Frozen ${summary.passed}/${summary.total}`)}</span>
                {summary.humanGateCount + summary.autoPassCount > 0 && (
                    <Fragment>
                        <span class="acp-step-summary-stat">{text(`人工关口 ${summary.humanGateCount} 个`, `${summary.humanGateCount} human gate`)}</span>
                        <span class="acp-step-summary-stat">{text(`自动放行 ${summary.autoPassCount} 个`, `${summary.autoPassCount} auto-pass`)}</span>
                    </Fragment>
                )}
                {summary.awaitingApproval > 0 && (
                    <span class="acp-step-summary-stat is-attention">{text(`待人工放行 ${summary.awaitingApproval}`, `${summary.awaitingApproval} awaiting approval`)}</span>
                )}
                {summary.blocked > 0 && (
                    <span class="acp-step-summary-stat is-blocked">{text(`阻塞待处理 ${summary.blocked}`, `${summary.blocked} blocked`)}</span>
                )}
            </div>
            <ol class="acp-step-bar" aria-label={text('步骤进度', 'Step progress')}>
                {steps.map((step, index) => {
                    const icon = STATUS_ICON[step.status] ?? '•';
                    return (
                        <li key={step.stepId} class={`acp-step-chip acp-step-${step.status}${step.stepId === selected.stepId ? ' is-selected' : ''}`}>
                            <button type="button" class="acp-step-chip-btn" onClick={() => { setSelectedId(step.stepId); setError(''); setNotice(''); setConfirmCancel(false); setConfirmRollback(false); }}>
                                <span class="acp-step-number">{index + 1}</span>
                                <span class="acp-step-title">{step.title}</span>
                                <span class="acp-step-status">{icon} {stepStatusLabel(step.status, language)}</span>
                                {step.gateStage && <span class="acp-step-stage">{gateStageLabel(step.gateStage, language)}</span>}
                                {step.gates && <StepPolicyTag humanGate={step.gates.humanGate !== false} />}
                            </button>
                        </li>
                    );
                })}
            </ol>

            <div class="acp-step-detail">
                <header class="acp-step-detail-head">
                    <h4>{text(`第 ${selectedIndex + 1}/${steps.length} 步`, `Step ${selectedIndex + 1}/${steps.length}`)} · {selected.title}</h4>
                    <span class={`acp-kind-tag acp-step-${selected.status}`}>{stepStatusLabel(selected.status, language)}</span>
                    {selected.gates && <StepPolicyTag humanGate={selected.gates.humanGate !== false} />}
                </header>
                {selected.status === 'checking' && selected.gateStage && (
                    <p class="acp-muted">{text('当前门阀子阶段：', 'Current gate stage: ')}{gateStageLabel(selected.gateStage, language)}</p>
                )}
                {blocked && (
                    <p class="acp-step-blocked">
                        {text('阻塞原因：', 'Blocked: ')}{blockedReasonLabel(selected.blockedReason, language)}
                        {selected.blockedSessionRole ? ` · ${companionRoleLabel(selected.blockedSessionRole, language)}` : ''}
                        {selected.blockedDetail ? ` — ${selected.blockedDetail}` : ''}
                    </p>
                )}

                {selected.gates && <StepGateCombo gates={selected.gates} />}

                <h5>{text('三道检查结果', 'Three gate results')}</h5>
                <GateReceipts receipts={selected.gateReceipts} />

                <h5>{text('冻结产物', 'Frozen artifacts')}</h5>
                <FrozenArtifacts artifacts={selected.frozenArtifacts} onOpenFile={onOpenFile} onPreviewArtifact={onPreviewArtifact} previewablePaths={previewablePaths} />
                <p class="acp-muted">
                    {text('执行轮次', 'Attempts')} {selected.attemptCount} · {text('脚本打回', 'Script bounces')} {selected.scriptBounceCount}
                    {' '}· {text('复审退修', 'QA revisions')} {selected.qaRevisionCount} · {text('评分打回', 'Rubric bounces')} {selected.rubricBounceCount}
                </p>

                <h5>{text('三伴生会话', 'Three companion sessions')}</h5>
                <CompanionSessions sessions={orchestration.sessions} />

                {error && <p class="acp-decision-error" role="alert">{error}</p>}
                {notice && <p class="acp-decision-message">{notice}</p>}

                {selected.status === 'awaiting_approval' && (
                    <div class="acp-step-actions">
                        {!hasPreviewableArtifact(selected.frozenArtifacts, onOpenFile ? previewablePaths : undefined) && (
                            <p class="acp-step-missing-material" role="status">
                                {text('该步骤尚未提交可预览的审核产物或链接，建议先退修补充审核材料后再放行。',
                                    'This step has no previewable review artifact or link yet; request changes to add review material before approving.')}
                            </p>
                        )}
                        <p class="acp-muted">
                            {text('候选版本', 'Candidate')} {selected.resultRevision ?? '—'} · {text('摘要', 'digest')} {shortDigest(selected.resultDigest)}
                        </p>
                        <textarea value={note} maxLength={4000} placeholder={text('备注（退修时必填）', 'Note, required to request changes')} onInput={event => setNote(event.currentTarget.value)} />
                        <div class="acp-review-buttons acp-sticky-actions">
                            <button type="button" class="acp-button acp-primary" disabled={busy}
                                onClick={() => void run(() => acpTaskService.decideWorkbenchStep(detail.jobId, selected.stepId, {
                                    decision: 'approve', resultRevision: selected.resultRevision, resultDigest: selected.resultDigest,
                                }), text('已批准放行。', 'Approved.'))}>
                                {text('批准放行', 'Approve')}
                            </button>
                            <button type="button" class="acp-button" disabled={busy || !note.trim()}
                                onClick={() => void run(() => acpTaskService.decideWorkbenchStep(detail.jobId, selected.stepId, { decision: 'request_changes', note: note.trim() }), text('已退修。', 'Changes requested.'))}>
                                {text('退修', 'Request changes')}
                            </button>
                            {!confirmCancel ? (
                                <button type="button" class="acp-button" disabled={busy} onClick={() => setConfirmCancel(true)}>
                                    {text('中止整单', 'Abort whole job')}
                                </button>
                            ) : (
                                <Fragment>
                                    <button type="button" class="acp-button acp-primary" disabled={busy}
                                        onClick={() => void run(() => acpTaskService.decideWorkbenchStep(detail.jobId, selected.stepId, { decision: 'cancel', ...(note.trim() ? { note: note.trim() } : {}) }), text('已中止整单。', 'Whole job aborted.'))}>
                                        {text('确认中止整单', 'Confirm abort')}
                                    </button>
                                    <button type="button" class="acp-link" disabled={busy} onClick={() => setConfirmCancel(false)}>{text('取消', 'Cancel')}</button>
                                </Fragment>
                            )}
                        </div>
                    </div>
                )}

                {blocked && (
                    <div class="acp-step-actions">
                        <textarea value={note} maxLength={4000} placeholder={text('备注（可选）', 'Note (optional)')} onInput={event => setNote(event.currentTarget.value)} />
                        <div class="acp-review-buttons acp-sticky-actions">
                            <button type="button" class="acp-button" disabled={busy}
                                onClick={() => void run(() => acpTaskService.recoverWorkbenchStep(detail.jobId, selected.stepId, { action: 'retry', ...(note.trim() ? { note: note.trim() } : {}) }), text('已重试续发原会话。', 'Retry dispatched.'))}>
                                {text('重试续发原会话', 'Retry original session')}
                            </button>
                            <button type="button" class="acp-button" disabled={busy || !canReset}
                                title={canReset ? text('仅重置断连的伴生会话', 'Reopen only the disconnected companion session') : text('仅当阻塞原因为「会话断连」且已记录断连会话时才可重开', 'Only available for a lost companion session')}
                                onClick={() => void run(() => acpTaskService.recoverWorkbenchStep(detail.jobId, selected.stepId, buildResetSessionRequest(selected, note)), text('已批准仅重开断连会话。', 'Reopened the lost session only.'))}>
                                {text('批准仅重开断连会话', 'Reopen the lost session only')}
                            </button>
                            {!confirmCancel ? (
                                <button type="button" class="acp-button" disabled={busy} onClick={() => setConfirmCancel(true)}>
                                    {text('中止整单', 'Abort whole job')}
                                </button>
                            ) : (
                                <Fragment>
                                    <button type="button" class="acp-button acp-primary" disabled={busy}
                                        onClick={() => void run(() => acpTaskService.decideWorkbenchStep(detail.jobId, selected.stepId, { decision: 'cancel', ...(note.trim() ? { note: note.trim() } : {}) }), text('已中止整单。', 'Whole job aborted.'))}>
                                        {text('确认中止整单', 'Confirm abort')}
                                    </button>
                                    <button type="button" class="acp-link" disabled={busy} onClick={() => setConfirmCancel(false)}>{text('取消', 'Cancel')}</button>
                                </Fragment>
                            )}
                        </div>
                        <p class="acp-muted">
                            {canReset
                                ? text('仅重开断连会话会自动注入已锁定前序步骤的产物摘要，健康伴生会话保持不变。', 'Reopening the lost session injects the locked prior-step artifact summaries; healthy companion sessions stay untouched.')
                                : text('「批准仅重开断连会话」仅在阻塞原因为「会话断连」且已记录断连会话时可用；其它阻塞请用重试或人工接管放行。', 'Reopening the lost session is only available for a lost companion session; otherwise retry or take over.')}
                        </p>
                        <div class="acp-takeover-form">
                            <strong>{text('人工接管放行', 'Manual takeover')}</strong>
                            <input value={takeoverRevision} placeholder={text('resultRevision', 'resultRevision')} onInput={event => setTakeoverRevision(event.currentTarget.value)} />
                            <input value={takeoverDigest} placeholder={text('resultDigest（sha256）', 'resultDigest (sha256)')} onInput={event => setTakeoverDigest(event.currentTarget.value)} />
                            <input value={takeoverPath} placeholder={text('产物路径', 'Artifact path')} onInput={event => setTakeoverPath(event.currentTarget.value)} />
                            <button type="button" class="acp-button acp-primary" disabled={busy || !takeoverRevision.trim() || !takeoverDigest.trim() || !takeoverPath.trim()}
                                onClick={() => void run(() => acpTaskService.recoverWorkbenchStep(detail.jobId, selected.stepId, {
                                    action: 'takeover_pass', resultRevision: takeoverRevision.trim(), resultDigest: takeoverDigest.trim(),
                                    // The page cannot stat a remote artifact, so it omits `size` entirely instead of fabricating a fake byte count.
                                    frozenArtifacts: [{ path: takeoverPath.trim(), digest: takeoverDigest.trim() }],
                                    ...(note.trim() ? { note: note.trim() } : {}),
                                }), text('已人工接管放行。', 'Taken over and passed.'))}>
                                {text('人工接管放行', 'Take over and pass')}
                            </button>
                        </div>
                    </div>
                )}

                {canRollback && (
                    <div class="acp-step-actions">
                        {!confirmRollback ? (
                            <button type="button" class="acp-button" disabled={busy} onClick={() => setConfirmRollback(true)}>
                                {text('回退重跑此步', 'Roll back and re-run this step')}
                            </button>
                        ) : (
                            <div class="acp-cancel-confirm">
                                <span>{text('回退会重锁此步之后的后续步骤，确认？', 'Rolling back re-locks every later step. Continue?')}</span>
                                <button type="button" class="acp-button acp-primary" disabled={busy}
                                    onClick={() => void run(() => acpTaskService.rollbackWorkbenchStep(detail.jobId, selected.stepId, {}), text('已回退重跑。', 'Rolled back.'))}>
                                    {text('确认回退', 'Confirm rollback')}
                                </button>
                                <button type="button" class="acp-link" disabled={busy} onClick={() => setConfirmRollback(false)}>{text('取消', 'Cancel')}</button>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </section>
    );
}
