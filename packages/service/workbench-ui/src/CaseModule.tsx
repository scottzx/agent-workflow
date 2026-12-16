import { useEffect, useRef, useState } from 'preact/hooks';
import { acpCaseService } from './api';
import { useCanvasPan } from './canvas-pan';
import { navigateCase, parseAcpCaseHash, snapshotUrl } from './model';
import type { AcpCaseDetail, AcpCaseDagNode, AcpCaseEdge, AcpCaseGraph, AcpCaseRouteProposal, AcpCaseSummary, AcpCaseWorkflowExport, AcpInboxItem, AcpTaskSummary } from './types';
import { layoutCaseDag, routeProposalReasonLabel, selectActiveCaseData } from './case-dag-model';
import { Skeleton } from './LazyView';
import { LazyArtifactDrawer, LazyArtifactItem } from './lazy-panels';
import { useChunkedList, useLoadMoreSentinel } from './paging';
import { channelLabel, date, EmptyState, ErrorState, errorText, language, navigateAcpTask, Status, taskStatus, text } from './ui';
import { approvalKindLabel } from './glossary';

export { navigateCase };

/**
 * The workbench's first screen is a thing: what it is for, who is working on it, what waits for a person, and
 * which version each decision is about. The canvas only projects the ledger: happened edges are solid, proposals
 * are dashed, and a convention that has not fired is written on the current node instead of drawn as a path.
 */

function CaseRoute() {
    const read = () => parseAcpCaseHash(location.hash) ?? {};
    const [route, setRoute] = useState(read);
    useEffect(() => {
        const update = () => setRoute(read());
        window.addEventListener('hashchange', update);
        return () => window.removeEventListener('hashchange', update);
    }, []);
    return route;
}

/**
 * A decision names the reviewer either way; what differs is whether the gateway saw its own page
 * session or a host forwarding for the page with the shared secret. A caller running as the same user
 * can read that secret, so a relayed decision is marked instead of being shown as a verified click.
 */
function decisionSource(via?: 'page' | 'relay') {
    if (via === 'page') return text('（网关页面）', ' (gateway page)');
    if (via === 'relay') return text('（宿主转发，未核验点击）', ' (relayed, click unverified)');
    return '';
}

const edgeLabels: Record<AcpCaseEdge['status'], [string, string]> = {
    proposed: ['提议', 'Proposed'],
    accepted: ['已接受，待开下一单', 'Accepted, not opened yet'],
    taken: ['已交接', 'Handed over'],
    rejected: ['已拒绝', 'Rejected'],
};

function EdgeRow({
    edge,
    caseId,
    onDecide,
    busy,
    onPreview,
    focused,
}: {
    edge: AcpCaseEdge;
    caseId: string;
    onDecide: (edge: AcpCaseEdge, decision: 'accept' | 'reject') => void;
    busy: boolean;
    onPreview: (artifact: { url: string; name: string; mediaType?: string }) => void;
    focused?: boolean;
}) {
    const label = edgeLabels[edge.status];
    return (
        <li id={`handoff-${edge.handoffId}`} class={`acp-case-edge${edge.happened ? ' is-happened' : ' is-proposed'}${focused ? ' is-focused' : ''}`}>
            <span class="acp-case-edge-line" aria-hidden="true" />
            <div>
                <strong>
                    {text(label[0], label[1])} · {edge.toTargetId} / {edge.purpose}
                </strong>
                <small class="acp-muted">
                    {edge.reason} · {text('版本', 'revision')} {edge.artifactRevision} · {edge.artifactDigest.slice(0, 12)}
                </small>
                {edge.decidedBy && (
                    <small class="acp-muted">
                        {text('决定人', 'Decided by')}{' '}
                        {edge.decidedBy.kind === 'person' ? edge.decidedBy.id || text('本机用户', 'Local user') : edge.decidedBy.agent || edge.decidedBy.sessionId}
                        {decisionSource(edge.decidedBy.via)}
                    </small>
                )}
                {edge.snapshots?.length ? (
                    <span class="acp-artifact-row">
                        <small class="acp-muted">{text('已冻结', 'Frozen')}</small>
                        {edge.snapshots.map(item => (
                            <a
                                key={item.digest}
                                href={snapshotUrl(caseId, edge.handoffId, item.digest)}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={event => {
                                    event.preventDefault();
                                    onPreview({ url: snapshotUrl(caseId, edge.handoffId, item.digest), name: item.name, mediaType: item.mediaType });
                                }}
                            >
                                {item.name}
                            </a>
                        ))}
                    </span>
                ) : null}
            </div>
            {edge.status === 'proposed' && (
                <div class="acp-review-buttons">
                    <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => onDecide(edge, 'accept')}>
                        {text('接受这一版', 'Accept this version')}
                    </button>
                    <button type="button" class="acp-button" disabled={busy} onClick={() => onDecide(edge, 'reject')}>
                        {text('拒绝', 'Reject')}
                    </button>
                </div>
            )}
        </li>
    );
}

function InboxRow({ item, onOpen }: { item: AcpInboxItem; onOpen: (item: AcpInboxItem) => void }) {
    const kind =
        item.kind === 'review'
            ? text('产物审核', 'Review')
            : item.kind === 'process_request'
              ? text('执行求助', 'Runtime Request')
              : item.kind === 'step_gate'
                ? approvalKindLabel('step_gate', language)
                : item.kind === 'proposal'
                  ? item.proposalKind === 'eval_change' || item.proposalKind === 'permission_escalation' || item.proposalKind === 'promote_formal'
                    ? text('高危治理审批', 'Governance Approval')
                    : text('规则改进建议', 'Rule Suggestion')
                  : text('交接申请', 'Handoff Request');
    const openLabel = item.kind === 'step_gate' ? text('查看步骤', 'Open step') : text('去处理', 'Open');
    return (
        <li class="acp-inbox-row">
            <span class={`acp-mode-label${item.proposalKind === 'locked' ? ' is-locked' : ''}`}>{kind}</span>
            <div>
                <strong>{item.title}</strong>
                <small class="acp-muted">
                    {item.summary}
                    {item.revision ? ` · ${item.revision}` : ''}
                    {item.channel ? ` · ${channelLabel(item.channel)}` : ''}
                </small>
            </div>
            <button type="button" class="acp-link" onClick={() => onOpen(item)}>
                {openLabel}
            </button>
        </li>
    );
}

function CaseDag({
    detail,
    onOpenTask,
    onOpenEdge,
}: {
    detail: AcpCaseDetail;
    onOpenTask: (jobId: string) => void;
    onOpenEdge: (handoffId: string) => void;
}) {
    // Called unconditionally (before the empty return) so the hook order never changes.
    const canvasRef = useCanvasPan<HTMLDivElement>();
    const tasks = detail.tasks;
    if (!tasks.length) return null;
    const depth = new Map(tasks.map(task => [task.jobId, 0]));
    const links = detail.edges.filter(edge => edge.status !== 'rejected' && edge.childJobId && depth.has(edge.childJobId));
    for (let pass = 0; pass < tasks.length; pass++) {
        let changed = false;
        for (const edge of links) {
            const next = (depth.get(edge.fromJobId) ?? 0) + 1;
            if ((depth.get(edge.childJobId!) ?? 0) < next) { depth.set(edge.childJobId!, next); changed = true; }
        }
        if (!changed) break;
    }
    const columns = new Map<number, AcpTaskSummary[]>();
    for (const task of tasks) {
        const column = depth.get(task.jobId) ?? 0;
        columns.set(column, [...(columns.get(column) ?? []), task]);
    }
    const nodeW = 168, nodeH = 78, gapX = 56, gapY = 22;
    const pos = new Map<string, { x: number; y: number }>();
    let maxX = nodeW + 32, maxY = nodeH + 32;
    for (const [column, list] of columns) {
        list.forEach((task, index) => {
            const point = { x: 20 + column * (nodeW + gapX), y: 20 + index * (nodeH + gapY) };
            pos.set(task.jobId, point);
            maxX = Math.max(maxX, point.x + nodeW + 40);
            maxY = Math.max(maxY, point.y + nodeH + 28);
        });
    }
    const ghosts = detail.edges.filter(edge => edge.status === 'proposed' && !edge.childJobId);
    ghosts.forEach((edge, index) => {
        const from = pos.get(edge.fromJobId);
        if (!from) return;
        maxX = Math.max(maxX, from.x + nodeW + gapX + nodeW);
        maxY = Math.max(maxY, from.y + index * 18 + nodeH);
    });
    return (
        <section class="acp-detail-section">
            <h3>{text('跨角色流转', 'Cross-role flow')}</h3>
            <div class="acp-dag-scroll" ref={canvasRef} tabindex={0}>
                <svg class="acp-dag acp-case-dag" width={maxX} height={maxY} viewBox={`0 0 ${maxX} ${maxY}`} role="img" aria-label={text('事情流转图', 'Case flow')}>
                    <defs>
                        <marker id="acp-dag-arrow-case" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                            <path d="M0,0 L7,3 L0,6 Z" class="acp-dag-arrow" />
                        </marker>
                    </defs>
                    {detail.edges.filter(edge => edge.status !== 'rejected').map(edge => {
                        const from = pos.get(edge.fromJobId);
                        const to = edge.childJobId ? pos.get(edge.childJobId) : undefined;
                        if (!from) return null;
                        const x2 = to ? to.x : from.x + nodeW + gapX;
                        const y2 = to ? to.y + nodeH / 2 : from.y + nodeH / 2;
                        const dashed = edge.status === 'proposed';
                        const label = edge.artifactDigest.slice(0, 8);
                        return (
                            <g key={edge.handoffId}>
                                <line x1={from.x + nodeW} y1={from.y + nodeH / 2} x2={x2} y2={y2} class={`acp-dag-edge${dashed ? ' is-dashed' : ''}`} marker-end="url(#acp-dag-arrow-case)" />
                                {dashed && (
                                    <line x1={from.x + nodeW} y1={from.y + nodeH / 2} x2={x2} y2={y2} class="acp-dag-hit" onClick={() => onOpenEdge(edge.handoffId)}>
                                        <title>{edge.reason}</title>
                                    </line>
                                )}
                                <text x={(from.x + nodeW + x2) / 2} y={(from.y + nodeH / 2 + y2) / 2 - 4} class="acp-dag-sub acp-dag-edge-label">
                                    <title>{edge.artifactDigest}</title>
                                    {label}
                                </text>
                            </g>
                        );
                    })}
                    {tasks.map(task => {
                        const point = pos.get(task.jobId)!;
                        const name = task.title || task.jobId;
                        const waiting = detail.conventions.filter(rule => !rule.achieved && (!rule.fromTargetId || rule.fromTargetId === task.targetId) && (!rule.fromPurpose || rule.fromPurpose === task.purpose));
                        const status = (task.executionStatus || 'unknown').replace(/[^a-z_]/gi, '');
                        const ticketLine = task.ticketSummary
                            ? `R${task.ticketSummary.round} ${task.ticketSummary.selfCheckDone}/${task.ticketSummary.selfCheckTotal}${task.ticketSummary.mismatches > 0 ? ` · ${text('分歧', 'mismatch')} ${task.ticketSummary.mismatches}` : ''}`
                            : text('无质检单', 'No QA sheet');
                        return (
                            <g key={task.jobId} class="acp-dag-click" onClick={() => onOpenTask(task.jobId)}>
                                <title>{name}</title>
                                <rect x={point.x} y={point.y} width={nodeW} height={nodeH} rx={8} class={`acp-dag-node is-${status}`} />
                                <circle cx={point.x + nodeW - 14} cy={point.y + 14} r={4} class={`acp-dag-dot is-${status}`} />
                                <text x={point.x + 8} y={point.y + 18} class="acp-dag-label">{clip(name, 16)}</text>
                                <text x={point.x + 8} y={point.y + 34} class="acp-dag-sub">{clip(`${channelLabel(task.channel)} · ${task.executionStatus}`, 22)}</text>
                                <text x={point.x + 8} y={point.y + 50} class="acp-dag-sub">
                                    <title>{ticketLine}</title>
                                    {clip(ticketLine, 22)}
                                </text>
                                {!!waiting.length && <text x={point.x + 8} y={point.y + 66} class="acp-dag-sub">{text('待触发', 'Waiting')} {waiting.length}</text>}
                            </g>
                        );
                    })}
                </svg>
            </div>
            <ul class="acp-dag-legend">
                <li><span class="acp-dag-swatch is-solid" />{text('实线：已交接', 'Solid: handed over')}</li>
                <li><span class="acp-dag-swatch is-dashed" />{text('虚线：待确认提议', 'Dashed: awaiting confirmation')}</li>
                <li><span class="acp-dag-swatch is-cached" />{text('蓝底：续跑缓存', 'Blue: cached rerun')}</li>
            </ul>
        </section>
    );
}

function clip(value: string, max: number) {
    const chars = Array.from(value);
    return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : value;
}

function trialWorkflowId(caseId: string): string {
    const safe = `case-${caseId}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128);
    return /^[a-z0-9]/.test(safe) ? safe : `case-${safe || 'trial'}`.slice(0, 128);
}

function dagStatusLabel(status: string): string {
    const labels: Record<string, [string, string]> = {
        pending: ['待执行', 'Pending'],
        running: ['执行中', 'Running'],
        awaiting_route: ['等待路线确认', 'Awaiting route review'],
        passed: ['已通过', 'Passed'],
        blocked: ['已阻断', 'Blocked'],
        canceled: ['已取消', 'Canceled'],
        not_started: ['未开始', 'Not started'],
        working: ['执行中', 'Working'],
        completed: ['已完成', 'Completed'],
        failed: ['失败', 'Failed'],
    };
    return labels[status] ? text(...labels[status]) : status;
}

function RuntimeDagNodeCard({ node, cycle }: { node: AcpCaseDagNode; cycle?: { used: number; maxCycles: number; remaining: number } }) {
    const action = node.action === 'continue'
        ? text('继续当前会话', 'Continue session')
        : text('交接到下一会话', 'Hand off to next session');
    return (
        <article class={`acp-case-dag-node-card is-${node.status}`}>
            <header>
                <code>{node.nodeId}</code>
                <span class={`acp-case-dag-status is-${node.status}`}>{dagStatusLabel(node.status)}</span>
            </header>
            <strong>{node.title || node.brief}</strong>
            <small>{action} · <code>{node.sessionSlot}</code></small>
            <small>
                {node.roleId ? `${text('角色', 'Role')} ${node.roleId}` : text('未指定角色', 'No role declared')}
                {node.targetId ? ` · ${text('目标', 'Target')} ${node.targetId}` : ''}
            </small>
            <small>
                {text('执行', 'Execution')}: {dagStatusLabel(node.executionStatus ?? 'not_started')}
                {' · '}{text('验收', 'Review')}: {dagStatusLabel(node.reviewStatus ?? 'pending')}
            </small>
            {cycle && (
                <span class={`acp-case-dag-cycle${cycle.remaining === 0 ? ' is-exhausted' : ''}`}>
                    {text('回路用量', 'Cycle usage')} {cycle.used}/{cycle.maxCycles}
                </span>
            )}
        </article>
    );
}

function RouteProposalCard({ proposal, busy, onDecide }: {
    proposal: AcpCaseRouteProposal;
    busy: boolean;
    onDecide: (proposal: AcpCaseRouteProposal, decision: 'approve' | 'reject', note?: string, briefOverride?: string) => void;
}) {
    const [note, setNote] = useState('');
    const [briefOverride, setBriefOverride] = useState('');
    return (
        <article class={`acp-route-proposal-card${proposal.riskLevel === 'high' || proposal.requiresPerson ? ' is-attention' : ''}`}>
            <header>
                <strong>{proposal.title || proposal.brief}</strong>
                <span class="acp-mode-label">{text('待确认路线', 'Route review')}</span>
            </header>
            <div class="acp-route-proposal-badges">
                {proposal.requestedAutonomy === 'propose' && <span class="acp-kind-tag">propose</span>}
                {proposal.riskLevel === 'high' && <span class="acp-kind-tag is-danger">{text('高风险', 'High risk')}</span>}
                {proposal.requiresPerson && <span class="acp-kind-tag is-warning">{text('需人工确认', 'Human review required')}</span>}
            </div>
            <small>{routeProposalReasonLabel(proposal, language)}</small>
            <small>
                {proposal.fromNodeId} → {proposal.sessionSlot}
                {proposal.targetId ? ` · ${proposal.targetId}` : ''}
                {proposal.roleId ? ` · ${proposal.roleId}` : ''}
            </small>
            <p>{proposal.brief}</p>
            <label>
                {text('备注（可选）', 'Note (optional)')}
                <textarea value={note} onInput={event => setNote(event.currentTarget.value)} maxLength={4000} />
            </label>
            <label>
                {text('批准时替换执行说明（可选）', 'Override the brief when approving (optional)')}
                <textarea value={briefOverride} onInput={event => setBriefOverride(event.currentTarget.value)} maxLength={4000} />
            </label>
            <div class="acp-review-buttons">
                <button type="button" class="acp-button acp-primary" disabled={busy} onClick={() => onDecide(proposal, 'approve', note.trim() || undefined, briefOverride.trim() || undefined)}>
                    {text('批准路线', 'Approve route')}
                </button>
                <button type="button" class="acp-button" disabled={busy} onClick={() => onDecide(proposal, 'reject', note.trim() || undefined)}>
                    {text('拒绝路线', 'Reject route')}
                </button>
            </div>
        </article>
    );
}

function RuntimeDagPanel({ graph, graphError, onChanged }: { graph: AcpCaseGraph | null; graphError: string; onChanged: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [exporting, setExporting] = useState(false);
    const [exportError, setExportError] = useState('');
    const [exported, setExported] = useState<AcpCaseWorkflowExport | null>(null);
    const [copied, setCopied] = useState(false);
    if (graphError) {
        return (
            <section class="acp-detail-section acp-case-dag-panel">
                <h3>{text('运行图', 'Runtime DAG')}</h3>
                <p class="acp-decision-error" role="alert">{graphError}</p>
            </section>
        );
    }
    if (!graph) {
        return (
            <section class="acp-detail-section acp-case-dag-panel">
                <h3>{text('运行图', 'Runtime DAG')}</h3>
                <p class="acp-muted">{text('正在读取运行图…', 'Loading runtime DAG…')}</p>
            </section>
        );
    }
    let layout: ReturnType<typeof layoutCaseDag> | null = null;
    let layoutError = '';
    try {
        layout = layoutCaseDag(graph);
    } catch (err) {
        layoutError = text('运行图无法显示：', 'The runtime DAG could not be displayed: ') + errorText(err);
    }
    if (layoutError) {
        return (
            <section class="acp-detail-section acp-case-dag-panel">
                <h3>{text('运行图', 'Runtime DAG')}</h3>
                <p class="acp-decision-error" role="alert">{layoutError}</p>
            </section>
        );
    }
    if (!layout || (!graph.nodes.length && !graph.proposals.length)) return null;

    const decide = async (proposal: AcpCaseRouteProposal, decision: 'approve' | 'reject', note?: string, briefOverride?: string) => {
        setBusy(true);
        setError('');
        setMessage('');
        try {
            await acpCaseService.decideRoute(graph.caseId, proposal.proposalId, { decision, ...(note ? { note } : {}), ...(briefOverride ? { briefOverride } : {}) });
            setMessage(decision === 'approve' ? text('路线已批准。', 'Route approved.') : text('路线已拒绝。', 'Route rejected.'));
            onChanged();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(false);
        }
    };
    const exportWorkflow = async () => {
        setExporting(true);
        setExportError('');
        setCopied(false);
        try {
            const result = await acpCaseService.exportWorkflow(graph.caseId, { workflowId: trialWorkflowId(graph.caseId),
                name: `${text('试跑工作流', 'Trial workflow')} · ${graph.title || graph.goal}`.slice(0, 200) });
            setExported(result);
        } catch (err) {
            setExportError(errorText(err));
        } finally {
            setExporting(false);
        }
    };
    const copyJson = async () => {
        if (!exported) return;
        try {
            await navigator.clipboard.writeText(exported.json);
            setCopied(true);
        } catch (err) {
            setExportError(errorText(err));
        }
    };
    return (
        <section class="acp-detail-section acp-case-dag-panel">
            <div class="acp-case-dag-heading">
                <div>
                    <h3>{text('运行图', 'Runtime DAG')}</h3>
                    <small class="acp-muted">
                        {text('图版本', 'Graph version')} {graph.graphVersion} · {text('会话槽位', 'Session slots')} {Object.keys(layout.slotUsage).length}
                        {' · '}{text('待确认路线', 'Pending routes')} {layout.pendingProposals.length}
                    </small>
                </div>
                {layout.canExportWorkflow && (
                    <button type="button" class="acp-button acp-primary" disabled={exporting} onClick={() => void exportWorkflow()}>
                        {exporting ? text('正在生成草案…', 'Building preview…') : text('导出试跑工作流', 'Export trial workflow')}
                    </button>
                )}
            </div>
            {error && <p class="acp-decision-error">{error}</p>}
            {message && <p class="acp-decision-message">{message}</p>}
            <div class="acp-case-dag-layers">
                {layout.layers.map(layer => (
                    <section class="acp-case-dag-layer" key={layer.layer}>
                        <h4>{text('第', 'Layer')} {layer.layer} {text('层', '')}</h4>
                        <div class="acp-case-dag-nodes">
                            {layer.nodes.map(node => <RuntimeDagNodeCard key={node.nodeId} node={node} cycle={layout.cycleUsage[node.sessionSlot]} />)}
                        </div>
                    </section>
                ))}
            </div>
            {layout.pendingProposals.length > 0 && (
                <div class="acp-route-proposal-list">
                    <h4>{text('待审批路线', 'Routes awaiting review')}</h4>
                    {layout.pendingProposals.map(proposal => (
                        <RouteProposalCard key={proposal.proposalId} proposal={proposal} busy={busy} onDecide={(item, decision, note, briefOverride) => void decide(item, decision, note, briefOverride)} />
                    ))}
                </div>
            )}
            {exportError && <p class="acp-decision-error">{exportError}</p>}
            {exported && (
                <div class="acp-case-workflow-export">
                    <p class="acp-case-workflow-notice">{text('已降级为人工关口（试跑版）', 'Downgraded to human gates (trial version)')}</p>
                    <small><code>{exported.suggestedPath}</code></small>
                    <small>{text('摘要', 'Digest')}: <code>{exported.digest}</code></small>
                    {exported.summary.linearizedFromBranching && (
                        <small>{text('分支轨迹已按确定性拓扑序线性化。', 'The branching trajectory was deterministically linearized.')}</small>
                    )}
                    <button type="button" class="acp-button" onClick={() => void copyJson()}>
                        {copied ? text('已复制 JSON', 'JSON copied') : text('复制 JSON', 'Copy JSON')}
                    </button>
                    <pre class="acp-case-workflow-json">{exported.json}</pre>
                </div>
            )}
        </section>
    );
}

function CaseDetail({ detail, graph, graphError, onChanged }: { detail: AcpCaseDetail; graph: AcpCaseGraph | null; graphError: string; onChanged: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [artifact, setArtifact] = useState<{ url: string; name: string; path?: string; mediaType?: string } | null>(null);
    const [focusHandoff, setFocusHandoff] = useState<string | undefined>();
    useEffect(() => {
        if (!focusHandoff) return;
        document.getElementById(`handoff-${focusHandoff}`)?.scrollIntoView({ block: 'nearest' });
    }, [focusHandoff]);
    const decide = async (edge: AcpCaseEdge, decision: 'accept' | 'reject') => {
        setBusy(true);
        setError('');
        setMessage('');
        try {
            await acpCaseService.decideHandoff(detail.caseId, edge.handoffId, { decision });
            setMessage(decision === 'accept' ? text('已接受这一版交接。', 'Handoff accepted.') : text('已拒绝这次交接。', 'Handoff rejected.'));
            onChanged();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(false);
        }
    };
    return (
        <section class="acp-detail acp-case-detail">
            <div class="acp-backbar">
                <button type="button" class="acp-button" onClick={() => navigateCase()}>
                    {text('← 返回列表', '← Back to list')}
                </button>
            </div>
            <header class="acp-detail-header">
                <div class="acp-detail-tools">
                    <div>
                        <strong>{detail.title || detail.goal || detail.caseId}</strong>
                    </div>
                    <div>
                        <button type="button" class="acp-button" onClick={onChanged}>
                            {text('刷新', 'Refresh')}
                        </button>
                    </div>
                </div>
                <p class="acp-channel-line">
                    <span>{detail.goal}</span>
                </p>
                <small class="acp-muted">
                    {text('创建于', 'Created')} {date(detail.createdAt)} · {detail.originSessionId}
                    {detail.legacy ? ` · ${text('旧记录投影', 'projected from older records')}` : ''}
                </small>
                {detail.artifactSpace && (
                    <small class="acp-muted">
                        {text('共享交付区', 'Shared output folder')} <code>{detail.artifactSpace}</code>
                    </small>
                )}
            </header>
            <div class="acp-detail-content">
                {error && <p class="acp-decision-error">{error}</p>}
                {message && <p class="acp-decision-message">{message}</p>}
                <RuntimeDagPanel graph={graph} graphError={graphError} onChanged={onChanged} />
                <CaseDag detail={detail} onOpenTask={jobId => navigateAcpTask({ jobId, full: false })} onOpenEdge={setFocusHandoff} />

                <section class="acp-detail-section">
                    <h3>
                        {text('待我确认', 'Waiting for me')} ({detail.inbox.filter(item => item.canDecide).length})
                    </h3>
                    {detail.inbox.length ? (
                        <ul class="acp-stage-list acp-inbox-list">
                            {detail.inbox.map(item => (
                                <InboxRow key={`${item.kind}-${item.id}`} item={item} onOpen={item => {
                                    if (item.kind === 'handoff') setFocusHandoff(item.id);
                                    else if (item.kind === 'review') navigateAcpTask({ jobId: item.jobId, reviewId: item.id, full: false });
                                    else navigateAcpTask({ jobId: item.jobId, full: false });
                                }} />
                            ))}
                        </ul>
                    ) : (
                        <p class="acp-muted">{text('这件事暂时没有等待确认的事。', 'Nothing on this case is waiting for a decision.')}</p>
                    )}
                </section>

                <section class="acp-detail-section">
                    <h3>{text('交接', 'Handoffs')}</h3>
                    {detail.edges.length ? (
                        <ul class="acp-stage-list acp-case-edges">
                            {detail.edges.map(edge => (
                                <EdgeRow key={edge.handoffId} edge={edge} caseId={detail.caseId} onDecide={decide} busy={busy} onPreview={setArtifact} focused={focusHandoff === edge.handoffId} />
                            ))}
                        </ul>
                    ) : (
                        <p class="acp-muted">{text('还没有交接。', 'No handoff yet.')}</p>
                    )}
                </section>

                <section class="acp-detail-section">
                    <h3>{text('流转规则', 'Handoff rules')}</h3>
                    {detail.conventions.length ? (
                        <ul class="acp-stage-list">
                            {detail.conventions.map(rule => (
                                <li key={rule.conventionId}>
                                    <span>{rule.achieved ? '✓' : '·'}</span>
                                    <div>
                                        <strong>
                                            {rule.toTargetId} / {rule.toPurpose}
                                        </strong>
                                        <small class="acp-muted">
                                            {rule.when === 'acceptance_accepted'
                                                ? text('验收通过后可交', 'May follow an accepted result')
                                                : rule.when === 'ticket_closed'
                                                  ? text('质检单关闭后可交', 'May follow a closed QA sheet')
                                                  : text('效果数据达标后可交', 'May follow a measured metric')}
                                            {rule.condition ? `：${rule.condition.metric} ${rule.condition.operator} ${rule.condition.value}` : ''}
                                        </small>
                                        <small class="acp-muted">
                                            {rule.requireHuman
                                                ? text('需要人工关口确认', 'Requires human gate confirmation')
                                                : text('验收通过即自动成立交接', 'Acceptance alone makes the handoff happen')}
                                        </small>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p class="acp-muted">{text('还没有流转规则。', 'No handoff rule yet.')}</p>
                    )}
                </section>

                <section class="acp-detail-section">
                    <h3>{text('任务', 'Tasks')}</h3>
                    <ul class="acp-stage-list">
                        {detail.tasks.map(task => (
                            <li key={task.jobId}>
                                <span />
                                <div>
                                    <strong>{task.title || task.jobId}</strong>
                                    <small class="acp-muted">
                                        {task.targetId} · {task.progressSummary}
                                    </small>
                                </div>
                                <Status value={taskStatus(task)} />
                            </li>
                        ))}
                    </ul>
                </section>

                <section class="acp-detail-section">
                    <h3>{text('产物', 'Artifacts')}</h3>
                    {detail.artifacts.length ? (
                        detail.artifacts.map((group, index) => (
                            <div class="acp-artifact-group" key={`${group.revision}-${index}`}>
                                <strong>
                                    {group.revision}
                                    {group.digest ? ` · ${group.digest.slice(0, 12)}` : ''}
                                </strong>
                                <div>
                                    {group.artifacts.map((item, position) => {
                                        const artifactItem = item as { path?: string; url?: string; mediaType?: string; sha256?: string };
                                        return (
                                            <LazyArtifactItem
                                                key={`${group.revision}-${position}`}
                                                jobId={group.jobId}
                                                artifact={artifactItem}
                                                onPreview={() =>
                                                    setArtifact({
                                                        url: artifactItem.url ?? '',
                                                        name: artifactItem.path?.split('/').pop() ?? text('产物', 'Artifact'),
                                                        path: artifactItem.path,
                                                        mediaType: artifactItem.mediaType,
                                                    })
                                                }
                                            />
                                        );
                                    })}
                                </div>
                            </div>
                        ))
                    ) : (
                        <p class="acp-muted">{text('还没有产物。', 'No artifact yet.')}</p>
                    )}
                </section>

                <section class="acp-detail-section">
                    <h3>{text('发布回执', 'Publication receipts')}</h3>
                    {detail.receipts.length ? (
                        <ul class="acp-stage-list">
                            {detail.receipts.map(receipt => (
                                <li key={receipt.receiptId}>
                                    <span />
                                    <div>
                                        <strong>
                                            {receipt.channel} · {receipt.remoteId}
                                        </strong>
                                        <small class="acp-muted">
                                            {receipt.artifactDigest.slice(0, 16)} · {date(receipt.publishedAt)}
                                        </small>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p class="acp-muted">{text('还没有回执。', 'No receipt yet.')}</p>
                    )}
                </section>

                <section class="acp-detail-section">
                    <h3>{text('外部事实', 'External facts')}</h3>
                    {detail.facts.length ? (
                        <ul class="acp-stage-list">
                            {detail.facts.map(fact => (
                                <li key={fact.factId}>
                                    <span />
                                    <div>
                                        <strong>
                                            {fact.metric} {fact.value}
                                            {fact.unit ? ` ${fact.unit}` : ''}
                                        </strong>
                                        <small class="acp-muted">
                                            {fact.source} · {date(fact.observedAt)}
                                        </small>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p class="acp-muted">{text('还没有事实。', 'No fact yet.')}</p>
                    )}
                </section>
            </div>
            {artifact && (
                <LazyArtifactDrawer
                    jobId=""
                    artifact={{ path: artifact.path, url: artifact.url, mediaType: artifact.mediaType }}
                    onClose={() => setArtifact(null)}
                />
            )}
        </section>
    );
}

export function CaseModule({ refreshKey }: { refreshKey: number }) {
    const route = CaseRoute();
    const [detail, setDetail] = useState<AcpCaseDetail | null>(null);
    const [graph, setGraph] = useState<AcpCaseGraph | null>(null);
    const [detailRevision, setDetailRevision] = useState(0);
    const [goal, setGoal] = useState('');
    const [origin, setOrigin] = useState('');
    const [origins, setOrigins] = useState<string[]>([]);
    const [creating, setCreating] = useState(false);
    const [formError, setFormError] = useState('');
    const [detailError, setDetailError] = useState('');
    const [graphError, setGraphError] = useState('');
    const [errorCaseId, setErrorCaseId] = useState<string | undefined>();
    const requestCaseId = useRef(0);
    const loadedCaseIdRef = useRef<string | undefined>(undefined);
    const originRef = useRef('');
    originRef.current = origin;
    const list = useChunkedList<AcpCaseSummary>({
        active: true,
        refreshKey,
        resetKey: 'cases',
        pageSize: 20,
        idOf: item => `${item.originSessionId}:${item.caseId}`,
        fetchPage: async (offset, limit) => {
            const next = await acpCaseService.list(offset, limit);
            setOrigins(next.origins);
            if (!originRef.current && next.origins[0]) setOrigin(next.origins[0]);
            return next;
        },
    });
    const sentinel = useLoadMoreSentinel(list.items.length < list.total, list.items.length, list.loadMore);

    useEffect(() => {
        const requestedCaseId = route.caseId;
        const caseChanged = loadedCaseIdRef.current !== requestedCaseId;
        loadedCaseIdRef.current = requestedCaseId;
        const request = ++requestCaseId.current;
        let cancelled = false;
        const isCurrent = () => !cancelled && requestCaseId.current === request;
        if (caseChanged || !requestedCaseId) {
            setDetail(null);
            setGraph(null);
            setDetailError('');
            setGraphError('');
        }
        setErrorCaseId(requestedCaseId);
        if (!requestedCaseId) return () => { cancelled = true; };

        void acpCaseService.get(requestedCaseId)
            .then(next => {
                if (isCurrent()) {
                    setDetailError('');
                    setDetail(next);
                }
            })
            .catch(err => {
                if (isCurrent()) setDetailError(errorText(err));
            });
        void acpCaseService.graph(requestedCaseId)
            .then(nextGraph => {
                if (isCurrent()) {
                    setGraphError('');
                    setGraph(nextGraph);
                }
            })
            .catch(err => {
                if (isCurrent()) setGraphError(errorText(err));
            });
        return () => {
            cancelled = true;
        };
    }, [route.caseId, refreshKey, detailRevision]);

    const { detail: activeDetail, graph: activeGraph } = selectActiveCaseData(route.caseId, detail, graph);
    const activeDetailError = errorCaseId === route.caseId ? detailError : '';
    const activeGraphError = errorCaseId === route.caseId ? graphError : '';

    const open = async () => {
        if (!goal.trim() || !origin) return;
        setCreating(true);
        setFormError('');
        try {
            await acpCaseService.open({ originSessionId: origin, goal: goal.trim() });
            setGoal('');
            list.reload();
        } catch (err) {
            setFormError(errorText(err));
        } finally {
            setCreating(false);
        }
    };

    const rows = list.items;
    const error = list.error;
    return (
        <div class={`acp-workbench-body${route.caseId ? ' has-case-detail' : ''}`}>
            <div class="acp-workbench-table">
                {!list.settled && !error && <Skeleton lines={5} />}
                {(error || formError) && (
                    <ErrorState
                        title={text('事情读取失败', 'Could not load cases')}
                        message={formError || error}
                        onRetry={() => list.reload()}
                    />
                )}
                <form class="acp-case-create" onSubmit={event => { event.preventDefault(); void open(); }}>
                    <label>
                        {text('新事情的目标', 'What is this thing for')}
                        <input
                            type="text"
                            value={goal}
                            placeholder={text('例如：本周公众号选题与发布', 'e.g. this week’s topics and publication')}
                            onInput={event => setGoal(event.currentTarget.value)}
                        />
                    </label>
                    <label>
                        {text('归属会话', 'Scope')}
                        <select value={origin} onChange={event => setOrigin(event.currentTarget.value)}>
                            {origins.map(item => (
                                <option key={item} value={item}>
                                    {item}
                                </option>
                            ))}
                        </select>
                    </label>
                    <button type="submit" class="acp-button acp-primary" disabled={creating || !goal.trim() || !origin}>
                        {text('开一件事', 'Open a case')}
                    </button>
                </form>
                <table class="acp-desktop-only">
                    <thead>
                        <tr>
                            <th>{text('目标', 'Goal')}</th>
                            <th>{text('任务', 'Tasks')}</th>
                            <th>{text('待我确认', 'Waiting for me')}</th>
                            <th>{text('归属会话', 'Scope')}</th>
                            <th>{text('最近进展', 'Last activity')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {list.settled && !rows.length && (
                            <tr>
                                <td colSpan={5} class="acp-muted">
                                    {text('还没有事情。开一件事，之后它的任务、交接和待确认都在这里。', 'No case yet. Open one; its tasks, handoffs and decisions live here.')}
                                </td>
                            </tr>
                        )}
                        {rows.map(item => (
                            <tr key={`${item.originSessionId}-${item.caseId}`} class={`acp-task-row${route.caseId === item.caseId ? ' is-selected' : ''}`}>
                                <td>
                                    <button
                                        type="button"
                                        class="acp-link acp-name-link"
                                        title={item.goal}
                                        onClick={() => navigateCase(item.caseId, item.originSessionId)}
                                    >
                                        <span class="acp-title-text">{item.title || item.goal || item.caseId}</span>
                                        <small title={item.caseId}>{item.caseId}</small>
                                    </button>
                                </td>
                                <td>{item.taskCount}</td>
                                <td>{item.pendingCount || '—'}</td>
                                <td class="acp-muted" title={item.originSessionId}>
                                    {item.originSessionId.length > 14 ? `${item.originSessionId.slice(0, 10)}…` : item.originSessionId}
                                </td>
                                <td class="acp-task-updated acp-nums">{date(item.lastActivityAt)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
                <div class="acp-mobile-cards">
                    {list.settled && !rows.length && (
                        <p class="acp-muted">
                            {text('还没有事情。开一件事，之后它的任务、交接和待确认都在这里。', 'No case yet. Open one; its tasks, handoffs and decisions live here.')}
                        </p>
                    )}
                    {rows.map(item => (
                        <button
                            key={`${item.originSessionId}-${item.caseId}`}
                            type="button"
                            class={`acp-mobile-card${item.pendingCount ? ' is-waiting_human' : ' is-working'}${route.caseId === item.caseId ? ' is-selected' : ''}`}
                            onClick={() => navigateCase(item.caseId, item.originSessionId)}
                        >
                            <span class="acp-mobile-card-head">
                                <strong>{item.title || item.goal || item.caseId}</strong>
                                <Status value={item.pendingCount ? 'waiting_human' : 'working'} />
                            </span>
                            <span class="acp-mobile-card-meta">
                                <span class="acp-mode-label acp-nums">{text(`${item.taskCount} 个任务`, `${item.taskCount} tasks`)}</span>
                                {!!item.pendingCount && <span class="acp-mode-label acp-nums">{text(`待确认 ${item.pendingCount}`, `${item.pendingCount} waiting`)}</span>}
                            </span>
                            <span class="acp-task-blocker">{item.goal}</span>
                            <time class="acp-task-updated acp-nums">{date(item.lastActivityAt)}</time>
                        </button>
                    ))}
                </div>
                {rows.length < list.total && (
                    <div class="acp-pagination">
                        <button type="button" class="acp-button" disabled={list.loadingMore} onClick={list.loadMore}>
                            {text(`加载更多（已显示 ${rows.length} / 共 ${list.total} 条）`, `Load more (${rows.length} of ${list.total})`)}
                        </button>
                    </div>
                )}
                <div ref={sentinel} class="acp-load-sentinel" />
            </div>
            {route.caseId && (
                <div class="acp-case-panel">
                    {activeDetailError && <ErrorState title={text('事情读取失败', 'Could not load case')} message={activeDetailError} />}
                    {activeDetail ? (
                        <CaseDetail key={activeDetail.caseId} detail={activeDetail} graph={activeGraph} graphError={activeGraphError} onChanged={() => { list.reload(); setDetailRevision(value => value + 1); }} />
                    ) : (
                        !activeDetailError && <EmptyState title={text('读取这件事', 'Reading the case')} />
                    )}
                </div>
            )}
        </div>
    );
}
