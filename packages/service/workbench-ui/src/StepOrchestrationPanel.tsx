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
    AcpStepRecord,
    AcpTaskDetail,
} from './types';
import { date, duration, text } from './ui';

const shortDigest = (digest?: string) => (digest ? digest.slice(0, 12) : '—');
const STATUS_ICON: Record<string, string> = {
    passed: '✓', running: '●', checking: '◐', awaiting_approval: '!', blocked: '⛔', locked: '🔒', canceled: '⊘',
};
const ROLE_ORDER: AcpCompanionRole[] = ['executor', 'checker', 'evaluator'];

function sessionStatusLabel(status: AcpCompanionSessionRef['status'], lang: 'zh-CN' | 'en'): string {
    const map: Record<string, [string, string]> = {
        idle: ['未启用（懒创建）', 'Not started (lazy)'],
        active: ['活跃', 'Active'],
        lost: ['断连', 'Disconnected'],
        closed: ['已关闭', 'Closed'],
    };
    const entry = map[status] ?? ['未启用（懒创建）', 'Not started (lazy)'];
    return lang === 'zh-CN' ? entry[0] : entry[1];
}

/** One read-only row of a step's three automated gate receipts, plus the human receipt if present. */
function GateReceipts({ receipts }: { receipts: AcpStepGateReceipts }) {
    const rows: { key: string; stage: string; outcome: string; note?: string; warn?: string }[] = [
        { key: 'script', stage: gateStageLabel('script', 'zh-CN'), outcome: receipts.script?.outcome ?? 'skipped', note: receipts.script?.note },
        { key: 'checklist', stage: gateStageLabel('checklist', 'zh-CN'), outcome: receipts.checklist?.outcome ?? 'skipped', note: receipts.checklist?.note,
            warn: receipts.checklist?.outcome === 'warning' ? text('告警', 'Warning') : undefined },
        { key: 'rubric', stage: gateStageLabel('rubric', 'zh-CN'), outcome: receipts.rubric?.outcome ?? 'skipped', note: receipts.rubric?.note,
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
                    <strong>{text('人工裁决', 'Human decision')}</strong>
                    <span class="acp-gate-outcome">{receipts.human.outcome}</span>
                    {receipts.human.note && <small class="acp-muted">{receipts.human.note}</small>}
                </div>
            )}
        </div>
    );
}

function FrozenArtifacts({ artifacts }: { artifacts?: AcpFrozenArtifact[] }) {
    if (!artifacts?.length) return <p class="acp-muted">{text('暂无冻结产物', 'No frozen artifacts')}</p>;
    return (
        <ul class="acp-frozen-list">
            {artifacts.map(item => (
                <li key={`${item.path}:${item.digest}`}>
                    <code>{item.path}</code>
                    <span class="acp-muted">digest {shortDigest(item.digest)} · {item.size}B</span>
                </li>
            ))}
        </ul>
    );
}

function CompanionSessions({ sessions }: { sessions?: Partial<Record<AcpCompanionRole, AcpCompanionSessionRef>> }) {
    return (
        <div class="acp-companion-grid">
            {ROLE_ORDER.map(role => {
                const slot = sessions?.[role];
                const usage = slot?.usage;
                return (
                    <div class={`acp-companion-card${slot ? ` is-${slot.status}` : ''}`} key={role}>
                        <div class="acp-companion-head">
                            <strong>{companionRoleLabel(role, 'zh-CN')}</strong>
                            <span class="acp-muted">{sessionStatusLabel(slot?.status ?? 'idle', 'zh-CN')}</span>
                        </div>
                        {slot ? (
                            <dl class="acp-companion-facts">
                                <div><dt>sessionId</dt><dd>{slot.sessionId ? slot.sessionId.slice(0, 12) : '—'}</dd></div>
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
export function StepOrchestrationPanel({ detail, onReload }: { detail: AcpTaskDetail; onReload: () => void }) {
    const orchestration = detail.stepOrchestration!;
    const steps = orchestration.steps;
    const progress = detail.stepProgress;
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
            setNote(''); setConfirmRollback(false);
            onReload();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    if (!selected) return null;
    const blocked = selected.status === 'blocked';
    const canRollback = selected.status === 'passed' || selected.status === 'blocked';
    const blockedRole = selected.blockedSessionRole ?? 'executor';

    return (
        <section class="acp-detail-section acp-step-orchestration">
            <h3>{text('步骤编排', 'Step orchestration')}</h3>
            <ol class="acp-step-bar" aria-label={text('步骤进度', 'Step progress')}>
                {steps.map((step, index) => {
                    const icon = STATUS_ICON[step.status] ?? '•';
                    return (
                        <li key={step.stepId} class={`acp-step-chip acp-step-${step.status}${step.stepId === selected.stepId ? ' is-selected' : ''}`}>
                            <button type="button" class="acp-step-chip-btn" onClick={() => { setSelectedId(step.stepId); setError(''); setNotice(''); }}>
                                <span class="acp-step-number">{index + 1}</span>
                                <span class="acp-step-title">{step.title}</span>
                                <span class="acp-step-status">{icon} {stepStatusLabel(step.status, 'zh-CN')}</span>
                                {step.gateStage && <span class="acp-step-stage">{gateStageLabel(step.gateStage, 'zh-CN')}</span>}
                            </button>
                        </li>
                    );
                })}
            </ol>

            <div class="acp-step-detail">
                <header class="acp-step-detail-head">
                    <h4>{text(`第 ${selectedIndex + 1}/${steps.length} 步`, `Step ${selectedIndex + 1}/${steps.length}`)} · {selected.title}</h4>
                    <span class={`acp-kind-tag acp-step-${selected.status}`}>{stepStatusLabel(selected.status, 'zh-CN')}</span>
                </header>
                {selected.status === 'checking' && selected.gateStage && (
                    <p class="acp-muted">{text('当前门阀子阶段：', 'Current gate stage: ')}{gateStageLabel(selected.gateStage, 'zh-CN')}</p>
                )}
                {blocked && (
                    <p class="acp-step-blocked">
                        {text('阻塞原因：', 'Blocked: ')}{blockedReasonLabel(selected.blockedReason, 'zh-CN')}
                        {selected.blockedSessionRole ? ` · ${companionRoleLabel(selected.blockedSessionRole, 'zh-CN')}` : ''}
                        {selected.blockedDetail ? ` — ${selected.blockedDetail}` : ''}
                    </p>
                )}

                <h5>{text('三道检查结果', 'Three gate results')}</h5>
                <GateReceipts receipts={selected.gateReceipts} />

                <h5>{text('冻结产物', 'Frozen artifacts')}</h5>
                <FrozenArtifacts artifacts={selected.frozenArtifacts} />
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
                            <button type="button" class="acp-button" disabled={busy}
                                onClick={() => void run(() => acpTaskService.decideWorkbenchStep(detail.jobId, selected.stepId, { decision: 'cancel', ...(note.trim() ? { note: note.trim() } : {}) }), text('已中止。', 'Canceled.'))}>
                                {text('中止', 'Cancel')}
                            </button>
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
                            <button type="button" class="acp-button" disabled={busy}
                                onClick={() => void run(() => acpTaskService.recoverWorkbenchStep(detail.jobId, selected.stepId, { action: 'reset_session', role: blockedRole, ...(note.trim() ? { note: note.trim() } : {}) }), text('已批准仅重开断连会话。', 'Reopened the lost session only.'))}>
                                {text('批准仅重开断连会话', 'Reopen the lost session only')}
                            </button>
                        </div>
                        <p class="acp-muted">{text('仅重开断连会话会自动注入已锁定前序步骤的产物摘要，健康伴生会话保持不变。', 'Reopening the lost session injects the locked prior-step artifact summaries; healthy companion sessions stay untouched.')}</p>
                        <div class="acp-takeover-form">
                            <strong>{text('人工接管放行', 'Manual takeover')}</strong>
                            <input value={takeoverRevision} placeholder={text('resultRevision', 'resultRevision')} onInput={event => setTakeoverRevision(event.currentTarget.value)} />
                            <input value={takeoverDigest} placeholder={text('resultDigest（sha256）', 'resultDigest (sha256)')} onInput={event => setTakeoverDigest(event.currentTarget.value)} />
                            <input value={takeoverPath} placeholder={text('产物路径', 'Artifact path')} onInput={event => setTakeoverPath(event.currentTarget.value)} />
                            <button type="button" class="acp-button acp-primary" disabled={busy || !takeoverRevision.trim() || !takeoverDigest.trim() || !takeoverPath.trim()}
                                onClick={() => void run(() => acpTaskService.recoverWorkbenchStep(detail.jobId, selected.stepId, {
                                    action: 'takeover_pass', resultRevision: takeoverRevision.trim(), resultDigest: takeoverDigest.trim(),
                                    frozenArtifacts: [{ path: takeoverPath.trim(), digest: takeoverDigest.trim(), size: 0 }],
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
