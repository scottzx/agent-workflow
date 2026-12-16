import { Fragment } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { acpCaseService, acpTaskService, AcpTaskApiError } from './api';
import { approvalsEmptyText, filterApprovalQueue } from './approvals-queue';
import { buildResetSessionRequest, canResetBlockedSession } from './step-actions';
import { approvalKey, readSeen, rememberSeen } from './approvals-sync';
import { hasPreviewableArtifact } from './step-viz';
import { ProcessRequestPanel } from './ProcessRequests';
import { LazyArtifactDrawer } from './lazy-panels';
import { safeArtifactUrl } from './model';
import type { ArtifactRef } from './Preview';
import {
    approvalKindLabel,
    blockedReasonLabel,
    companionRoleLabel,
    gateStageLabel,
    isGovernanceProposalKind,
    proposalGroupLabel,
    proposalKindLabel as formatProposalKindLabel,
    stageFilterLabel,
} from './glossary';
import type { AcpApprovalItem, AcpApprovalKind, AcpApprovals, AcpFrozenArtifact, AcpTaskDetail } from './types';
import { date, ErrorState, errorText, language, stageLabel, text } from './ui';

const kindLabel = (kind: AcpApprovalKind | 'all') => approvalKindLabel(kind, language);
const proposalKindLabel = (kind: NonNullable<AcpApprovalItem['proposalKind']>) => formatProposalKindLabel(kind, language);
const itemKindLabel = (item: AcpApprovalItem) =>
    item.kind === 'proposal' ? proposalGroupLabel(item.proposalKind, language) : kindLabel(item.kind);

function urgent(item: AcpApprovalItem, now: number): boolean {
    if (!item.deadlineAt) return false;
    const deadline = Date.parse(item.deadlineAt);
    return Number.isFinite(deadline) && deadline - now < 60_000;
}

/** The review material of one step gate, previewable right here in the approvals centre. */
function ApprovalArtifacts({ artifacts, onPreview }: { artifacts?: AcpFrozenArtifact[]; onPreview: (artifact: ArtifactRef) => void }) {
    if (!artifacts?.length) return null;
    return (
        <div class="acp-approval-artifacts">
            <strong>{text('审核材料', 'Review material')}</strong>
            <ul class="acp-frozen-list">
                {artifacts.map(item => {
                    const safeUrl = item.url ? safeArtifactUrl(item.url) : undefined;
                    const validDigest = /^[a-f0-9]{64}$/.test(item.digest);
                    const canPreview = Boolean(safeUrl) || validDigest;
                    const ref: ArtifactRef = { path: item.path, url: item.url, mediaType: item.mediaType, sha256: item.digest };
                    return (
                        <li key={`${item.path}:${item.digest}`}>
                            <code>{item.path}</code>
                            {canPreview && (
                                <button type="button" class="acp-link acp-frozen-preview" onClick={() => onPreview(ref)}>
                                    {text('在线预览', 'Preview')}
                                </button>
                            )}
                            {safeUrl && (
                                <a class="acp-frozen-link" href={safeUrl} target="_blank" rel="noopener noreferrer">
                                    {text('打开链接', 'Open link')}
                                </a>
                            )}
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

export function ApprovalsModule({
    view,
    seenTick,
    onReload,
    onViewed,
    onOpenTask,
    onOpenCase,
}: {
    view: AcpApprovals | null;
    seenTick: number;
    onReload: () => void;
    onViewed: () => void;
    onOpenTask: (jobId: string, reviewId?: string) => void;
    onOpenCase: (caseId: string, originSessionId?: string) => void;
}) {
    const [kind, setKind] = useState<AcpApprovalKind | 'all'>('all');
    const [channel, setChannel] = useState<'all' | 'formal' | 'trial'>('all');
    const [selectedId, setSelectedId] = useState<string | undefined>();
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [detail, setDetail] = useState<AcpTaskDetail | null>(null);
    const [note, setNote] = useState('');
    const [artifact, setArtifact] = useState<{ itemId: string; ref: ArtifactRef } | undefined>();
    const [confirmCancel, setConfirmCancel] = useState(false);
    const [shown, setShown] = useState(20);
    const [showDetail, setShowDetail] = useState(false);
    const now = Date.now();
    const items = view?.items ?? [];
    const queue = useMemo(() => filterApprovalQueue(items, kind, channel, now), [items, kind, channel, now]);
    const selected = queue.find(item => item.id === selectedId) ?? queue[0];
    // A proposal's summary and its body are often the same sentence: render it once, never as a repeated wall.
    const summary = (selected?.summary ?? '').trim();
    const bodyText = (selected?.text ?? '').trim();
    const showSummary = !!summary && summary !== bodyText;
    const visibleQueue = queue.slice(0, shown);
    const remaining = queue.length - visibleQueue.length;

    useEffect(() => {
        setShown(20);
    }, [kind, channel]);

    // Selecting a different approval leaves any half-armed "abort whole job" confirmation behind, and must
    // also drop a preview drawer opened for the PREVIOUS item so A's material never lingers over B.
    useEffect(() => {
        setConfirmCancel(false);
        setArtifact(undefined);
    }, [selected?.id]);

    useEffect(() => {
        if (!selected || (selected.kind !== 'review' && selected.kind !== 'proposal')) {
            setDetail(null);
            return;
        }
        let alive = true;
        acpTaskService.get(selected.jobId).then(next => { if (alive) setDetail(next); }).catch(() => { if (alive) setDetail(null); });
        return () => { alive = false; };
    }, [selected?.id, selected?.jobId, selected?.kind]);

    const open = (item: AcpApprovalItem) => {
        setSelectedId(item.id);
        setShowDetail(true);
        setError('');
        setNotice('');
        setNote('');
        setConfirmCancel(false);
        // Frame-level isolation: clear any preview drawer synchronously in the switch itself, so the A→B
        // frame can never pair A's artifact with B's jobId (the effect alone clears one render too late).
        setArtifact(undefined);
        rememberSeen(approvalKey(item));
        onViewed();
    };

    const finish = (message: string) => {
        setNotice(message);
        setError('');
        setConfirmCancel(false);
        const rest = queue.filter(item => item.id !== selected?.id);
        setSelectedId(rest[0]?.id);
        onReload();
    };

    const fail = (err: unknown) => {
        if (err instanceof AcpTaskApiError && err.status === 409) {
            setError(text('这条已经被别人处理了，已刷新。', 'This item changed. Refreshed.'));
            onReload();
            return;
        }
        setError(errorText(err));
    };

    const decideReview = async (action: 'approve' | 'changes_requested' | 'comment' | 'cancel') => {
        if (!selected?.revision || !selected.digest) return;
        if ((action === 'changes_requested' || action === 'comment') && !note.trim()) {
            setError(text('请写明理由。', 'A note is required.'));
            return;
        }
        setBusy(true);
        try {
            await acpTaskService.decide(selected.jobId, selected.id, {
                action, revision: selected.revision, digest: selected.digest, clientRequestId: crypto.randomUUID(),
                ...(note.trim() ? { note: note.trim() } : {}),
            });
            finish(text('审核已提交。', 'Review submitted.'));
        } catch (err) { fail(err); }
        finally { setBusy(false); }
    };

    const decideHandoff = async (decision: 'accept' | 'reject') => {
        if (!selected?.caseId || !selected.handoff) return;
        setBusy(true);
        try {
            await acpCaseService.decideHandoff(selected.caseId, selected.handoff.handoffId, { decision, ...(note.trim() ? { note: note.trim() } : {}) });
            finish(decision === 'accept' ? text('已接受这一版。', 'Accepted.') : text('已拒绝。', 'Rejected.'));
        } catch (err) { fail(err); }
        finally { setBusy(false); }
    };

    const decideProposal = async (state: 'accepted' | 'rejected' | 'done') => {
        if (!selected?.proposalId) return;
        if (!note.trim()) {
            setError(text('请填写理由。', 'A reason is required.'));
            return;
        }
        setBusy(true);
        try {
            await acpTaskService.decideProposal(selected.jobId, selected.proposalId, {
                state,
                note: note.trim(),
                /** Pass the loaded task's live attempt/round so an old-round card fails closed. */
                ...(detail?.currentAttemptId ? { expectedAttemptId: detail.currentAttemptId } : {}),
                ...(detail?.ticket?.round !== undefined ? { expectedRound: detail.ticket.round } : {}),
            });
            finish(
                isGovernanceProposalKind(selected.proposalKind)
                    ? text('治理审批已记录。', 'Governance decision recorded.')
                    : text('规则建议已记录。', 'Rule suggestion recorded.')
            );
        } catch (err) { fail(err); }
        finally { setBusy(false); }
    };

    const decideStep = async (decision: 'approve' | 'request_changes' | 'cancel') => {
        const gate = selected?.stepGate;
        if (!gate) return;
        if (decision === 'request_changes' && !note.trim()) {
            setError(text('退修必须写明意见。', 'A note is required to request changes.'));
            return;
        }
        setBusy(true);
        try {
            await acpTaskService.decideWorkbenchStep(selected!.jobId, gate.stepId, {
                decision,
                ...(decision === 'approve' ? { resultRevision: gate.resultRevision, resultDigest: gate.resultDigest } : {}),
                ...(note.trim() ? { note: note.trim() } : {}),
            });
            finish(decision === 'approve' ? text('已批准放行。', 'Approved.') : decision === 'cancel' ? text('已中止整单。', 'Whole job aborted.') : text('已退修。', 'Changes requested.'));
        } catch (err) { fail(err); }
        finally { setBusy(false); }
    };

    const recoverStep = async (action: 'retry' | 'reset_session') => {
        const gate = selected?.stepGate;
        if (!gate) return;
        setBusy(true);
        try {
            // Reopening a lost session uses the block's recorded role only; a retry carries just the note.
            // Never default the role to `'executor'`: that would reset a healthy executor on a bounce/gate error.
            const request = action === 'reset_session'
                ? buildResetSessionRequest(gate, note)
                : { action: 'retry' as const, ...(note.trim() ? { note: note.trim() } : {}) };
            await acpTaskService.recoverWorkbenchStep(selected!.jobId, gate.stepId, request);
            finish(action === 'retry' ? text('已重试续发原会话。', 'Retry dispatched.') : text('已批准仅重开断连会话。', 'Reopened the lost session only.'));
        } catch (err) { fail(err); }
        finally { setBusy(false); }
    };

    return (
        <div class="acp-approvals">
            <div class="acp-workbench-views" role="toolbar" aria-label={text('审批筛选', 'Approval filters')}>
                {(['all', 'process_request', 'step_gate', 'review', 'handoff', 'proposal'] as const).map(value => (
                    <button
                        key={value}
                        type="button"
                        class={value === 'proposal' ? 'is-secondary-filter' : undefined}
                        aria-pressed={kind === value}
                        onClick={() => setKind(value)}
                    >
                        {kindLabel(value)}
                        {view && value !== 'all' && <span>{view.counts[value]}</span>}
                    </button>
                ))}
                <span class="acp-filter-gap" />
                {(['all', 'formal', 'trial'] as const).map(value => (
                    <button key={value} type="button" aria-pressed={channel === value} onClick={() => setChannel(value)}>
                        {stageFilterLabel(value, language)}
                    </button>
                ))}
            </div>
            {!view && <p class="acp-muted">{text('正在读取待审批…', 'Loading approvals…')}</p>}
            {view && !queue.length && <p class="acp-muted">{approvalsEmptyText(items.length, language)}</p>}
            {!!queue.length && (
                <div class={`acp-approvals-split${showDetail ? ' is-showing-detail' : ''}`}>
                    <ul class="acp-approval-queue" aria-label={text('待审批队列', 'Approval queue')}>
                        {visibleQueue.map(item => {
                            const unseen = seenTick >= 0 && !readSeen().has(approvalKey(item));
                            return (
                                <li key={item.id}>
                                    <button type="button" class={`acp-approval-row${selected?.id === item.id ? ' is-selected' : ''}${urgent(item, now) ? ' is-urgent' : ''}`} onClick={() => open(item)}>
                                        {unseen && <span class="acp-unread-dot" aria-label={text('未读', 'Unread')} />}
                                        <span class="acp-approval-row-main">
                                            <strong class="acp-approval-title">{item.title}</strong>
                                            <span class="acp-approval-meta">
                                                {item.proposalKind && (
                                                    <span class={`acp-kind-tag${isGovernanceProposalKind(item.proposalKind) ? ' is-locked' : ''}`}>{proposalKindLabel(item.proposalKind)}</span>
                                                )}
                                                <span>{itemKindLabel(item)}</span>
                                                <span aria-hidden="true">·</span>
                                                <span>{stageLabel(item.channel)}</span>
                                                <span aria-hidden="true">·</span>
                                                <span>{date(item.createdAt)}</span>
                                            </span>
                                        </span>
                                    </button>
                                </li>
                            );
                        })}
                        {remaining > 0 && (
                            <li>
                                <button type="button" class="acp-button" onClick={() => setShown(count => count + 20)}>
                                    {text(`显示更多剩余 ${remaining} 条`, `Show the remaining ${remaining}`)}
                                </button>
                            </li>
                        )}
                    </ul>
                    {selected && (
                        <section class="acp-approval-detail" aria-live="polite">
                            <div class="acp-backbar">
                                <button type="button" class="acp-button" onClick={() => setShowDetail(false)}>
                                    {text('← 返回列表', '← Back to list')}
                                </button>
                            </div>
                            <header class="acp-approval-detail-head">
                                <div class="acp-approval-heading">
                                    <h2>{selected.title}</h2>
                                    <p class="acp-approval-meta">
                                        <span class={`acp-kind-tag${selected.kind === 'proposal' && isGovernanceProposalKind(selected.proposalKind) ? ' is-locked' : ''}`}>{itemKindLabel(selected)}</span>
                                        {selected.proposalKind && (
                                            <span class="acp-kind-tag">{proposalKindLabel(selected.proposalKind)}</span>
                                        )}
                                        {selected.roleId && <span>{selected.roleId}</span>}
                                        <span>{stageLabel(selected.channel)}</span>
                                        <span aria-hidden="true">·</span>
                                        <span>{date(selected.createdAt)}</span>
                                    </p>
                                    {showSummary && <p class="acp-approval-summary">{selected.summary}</p>}
                                </div>
                                <div class="acp-header-actions">
                                    <button type="button" class="acp-link" onClick={() => onOpenTask(selected.jobId, selected.kind === 'review' ? selected.id : undefined)}>
                                        {text('打开所属任务', 'Open task')}
                                    </button>
                                    {selected.caseId && (
                                        <button type="button" class="acp-link" onClick={() => onOpenCase(selected.caseId!, selected.originSessionId)}>
                                            {text('打开所属事项', 'Open case')}
                                        </button>
                                    )}
                                </div>
                            </header>
                            {error && <ErrorState title={text('没能提交', 'Could not submit')} message={error} onRetry={onReload} />}
                            {notice && <p class="acp-decision-message">{notice}</p>}
                            {selected.kind === 'process_request' && selected.processRequest && (
                                <>
                                    <ProcessRequestPanel jobId={selected.jobId} requests={[selected.processRequest]} onReload={() => finish(text('执行求助已处理。', 'Request handled.'))} />
                                </>
                            )}
                            {selected.kind === 'review' && (
                                <div class="acp-review-form">
                                    <p>{text('版本', 'Revision')} {selected.revision} · {selected.digest?.slice(0, 12)}</p>
                                    {detail?.reviews.find(review => review.reviewId === selected.id)?.preview.markdown && (
                                        <pre class="acp-approval-preview">{detail.reviews.find(review => review.reviewId === selected.id)?.preview.markdown}</pre>
                                    )}
                                    {detail?.reviews.find(review => review.reviewId === selected.id)?.preview.slides?.slice(0, 3).map((slide, index) => (
                                        <p key={index}><strong>{slide.title}</strong> {slide.message}</p>
                                    ))}
                                    <div class="acp-decision-box">
                                        <textarea value={note} maxLength={4000} placeholder={text('意见（要求修改或评论时必填）', 'Note, required to request changes or comment')} onInput={event => setNote(event.currentTarget.value)} />
                                        <div class="acp-review-buttons acp-sticky-actions">
                                            <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => void decideReview('approve')}>{text('通过', 'Approve')}</button>
                                            <button type="button" class="acp-button" disabled={busy} onClick={() => void decideReview('changes_requested')}>{text('要求修改', 'Request changes')}</button>
                                            <button type="button" class="acp-button" disabled={busy} onClick={() => void decideReview('comment')}>{text('评论', 'Comment')}</button>
                                            <button type="button" class="acp-button" disabled={busy} onClick={() => void decideReview('cancel')}>{text('放弃', 'Abandon')}</button>
                                        </div>
                                    </div>
                                </div>
                            )}
                            {selected.kind === 'handoff' && selected.handoff && (
                                <div class="acp-review-form">
                                    <p>{selected.handoff.reason}</p>
                                    <p class="acp-muted">{selected.handoff.toTargetId} / {selected.handoff.purpose} · {selected.handoff.artifactRevision} · {selected.handoff.artifactDigest.slice(0, 8)}</p>
                                    {selected.handoff.snapshots?.map(file => <p key={file.digest}>{file.name}</p>)}
                                    <div class="acp-decision-box">
                                        <textarea value={note} maxLength={4000} placeholder={text('备注（可选）', 'Note (optional)')} onInput={event => setNote(event.currentTarget.value)} />
                                        <div class="acp-review-buttons acp-sticky-actions">
                                            <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => void decideHandoff('accept')}>{text('接受这一版', 'Accept this version')}</button>
                                            <button type="button" class="acp-button" disabled={busy} onClick={() => void decideHandoff('reject')}>{text('拒绝', 'Reject')}</button>
                                        </div>
                                    </div>
                                </div>
                            )}
                            {selected.kind === 'proposal' && (
                                <div class="acp-review-form">
                                    {!!bodyText && <p class="acp-approval-body">{selected.text}</p>}
                                    {!!selected.evidence?.trim() && (
                                        <pre class="acp-approval-preview">{selected.evidence}</pre>
                                    )}
                                    <div class="acp-decision-box">
                                        <textarea value={note} maxLength={2000} placeholder={text('理由（必填）', 'Reason (required)')} onInput={event => setNote(event.currentTarget.value)} />
                                        <div class="acp-review-buttons acp-sticky-actions">
                                            <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => void decideProposal('accepted')}>{text('采纳', 'Accept')}</button>
                                            <button type="button" class="acp-button" disabled={busy} onClick={() => void decideProposal('rejected')}>{text('拒绝', 'Reject')}</button>
                                            <button type="button" class="acp-button" disabled={busy} onClick={() => void decideProposal('done')}>{text('已完成', 'Done')}</button>
                                        </div>
                                    </div>
                                </div>
                            )}
                            {selected.kind === 'step_gate' && selected.stepGate && (
                                <div class="acp-review-form">
                                    <p class="acp-muted">
                                        {text('第', 'Step')} {selected.stepGate.stepIndex}/{selected.stepGate.totalSteps} · {selected.stepGate.stepTitle}
                                    </p>
                                    {selected.stepGate.mode === 'awaiting_approval' && !hasPreviewableArtifact(selected.stepGate.frozenArtifacts) && (
                                        <p class="acp-step-missing-material" role="status">
                                            {text('该步骤尚未提交可预览的审核产物或链接，建议先退修补充审核材料后再放行。',
                                                'This step has no previewable review artifact or link yet; request changes to add review material before approving.')}
                                        </p>
                                    )}
                                    <ApprovalArtifacts artifacts={selected.stepGate.frozenArtifacts} onPreview={ref => setArtifact({ itemId: selected.id, ref })} />
                                    <div class="acp-gate-summary">
                                        <span>{gateStageLabel('script', language)}：{selected.stepGate.gateReceipts.script?.outcome ?? 'skipped'}</span>
                                        <span>{gateStageLabel('checklist', language)}：{selected.stepGate.gateReceipts.checklist?.outcome ?? 'skipped'}</span>
                                        <span>{gateStageLabel('rubric', language)}：{selected.stepGate.gateReceipts.rubric?.outcome ?? 'skipped'}</span>
                                    </div>
                                    {selected.stepGate.mode === 'blocked' ? (
                                        <Fragment>
                                            <p class="acp-step-blocked">
                                                {text('阻塞原因：', 'Blocked: ')}{blockedReasonLabel(selected.stepGate.blockedReason, language)}
                                                {selected.stepGate.blockedSessionRole ? ` · ${companionRoleLabel(selected.stepGate.blockedSessionRole, language)}` : ''}
                                                {selected.stepGate.blockedDetail ? ` — ${selected.stepGate.blockedDetail}` : ''}
                                            </p>
                                            <div class="acp-decision-box">
                                                <textarea value={note} maxLength={4000} placeholder={text('备注（可选）', 'Note (optional)')} onInput={event => setNote(event.currentTarget.value)} />
                                                <div class="acp-review-buttons acp-sticky-actions">
                                                    <button type="button" class="acp-button" disabled={busy} onClick={() => void recoverStep('retry')}>{text('重试续发原会话', 'Retry original session')}</button>
                                                    <button type="button" class="acp-button"
                                                        disabled={busy || !canResetBlockedSession(selected.stepGate)}
                                                        title={canResetBlockedSession(selected.stepGate)
                                                            ? text('仅重开意外断连的伴生会话，不影响已正常运行的其他角色', 'Reopen only the disconnected companion session without affecting healthy roles')
                                                            : text('仅当伴生会话意外断连且系统已记录断连角色时可用', 'Only available when a companion session disconnects')}
                                                        onClick={() => void recoverStep('reset_session')}>{text('重开断连会话', 'Reopen lost session')}</button>
                                                    {!confirmCancel ? (
                                                        <button type="button" class="acp-button" disabled={busy} onClick={() => setConfirmCancel(true)}>{text('中止整单', 'Abort whole job')}</button>
                                                    ) : (
                                                        <Fragment>
                                                            <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => void decideStep('cancel')}>{text('确认中止整单', 'Confirm abort')}</button>
                                                            <button type="button" class="acp-link" disabled={busy} onClick={() => setConfirmCancel(false)}>{text('取消', 'Cancel')}</button>
                                                        </Fragment>
                                                    )}
                                                    <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => onOpenTask(selected.jobId)}>{text('前往任务详情接管放行', 'Take over in task details')}</button>
                                                </div>
                                                {!canResetBlockedSession(selected.stepGate) && (
                                                    <p class="acp-muted">{text('「重开断连会话」仅当伴生会话意外断连时可用，不影响已正常运行的其他角色。', 'Reopen lost session is only available when a companion session disconnects.')}</p>
                                                )}
                                            </div>
                                        </Fragment>
                                    ) : (
                                        <Fragment>
                                            <p class="acp-muted">
                                                {text('候选版本', 'Candidate')} {selected.stepGate.resultRevision ?? '—'} · {text('摘要', 'digest')} {(selected.stepGate.resultDigest ?? '').slice(0, 12) || '—'}
                                            </p>
                                            <div class="acp-decision-box">
                                                <textarea value={note} maxLength={4000} placeholder={text('备注（退修时必填）', 'Note, required to request changes')} onInput={event => setNote(event.currentTarget.value)} />
                                                <div class="acp-review-buttons acp-sticky-actions">
                                                    <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => void decideStep('approve')}>{text('批准放行', 'Approve')}</button>
                                                    <button type="button" class="acp-button" disabled={busy || !note.trim()} onClick={() => void decideStep('request_changes')}>{text('退修', 'Request changes')}</button>
                                                    {!confirmCancel ? (
                                                        <button type="button" class="acp-button" disabled={busy} onClick={() => setConfirmCancel(true)}>{text('中止整单', 'Abort whole job')}</button>
                                                    ) : (
                                                        <Fragment>
                                                            <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => void decideStep('cancel')}>{text('确认中止整单', 'Confirm abort')}</button>
                                                            <button type="button" class="acp-link" disabled={busy} onClick={() => setConfirmCancel(false)}>{text('取消', 'Cancel')}</button>
                                                        </Fragment>
                                                    )}
                                                </div>
                                            </div>
                                        </Fragment>
                                    )}
                                </div>
                            )}
                        </section>
                    )}
                </div>
            )}
            {artifact && selected && artifact.itemId === selected.id && (
                <LazyArtifactDrawer key={selected.id} jobId={selected.jobId} artifact={artifact.ref} onClose={() => setArtifact(undefined)} />
            )}
        </div>
    );
}
