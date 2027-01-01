/**
 * PM Issue & PR Workbench view (`#acp/pm`).
 *
 * Connects to `/workbench/ui/api/pm/*` (backed by `@1agents/acp-service/pm` in `pm-gateway.ts`).
 * Reads are scoped to registered PM Scopes (with optional "All Scopes" global view); writes are
 * human-attributed (`authorKind: 'person'`) and guarded by `PAGE_ONLY_ROUTES` + CSRF on the gateway.
 */
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { acpPmService } from './api';
import { LazyMd } from './lazy-panels';
import type {
    AcpPmIssueDetail,
    AcpPmIssueKind,
    AcpPmIssueSummary,
    AcpPmPrDetail,
    AcpPmPrKind,
    AcpPmPrState,
    AcpPmPrSummary,
    AcpPmPrVerdict,
    AcpPmScope,
    AcpPmScopeCounts,
    AcpPmScopeList,
    AcpPmScopeMode,
} from './types';
import { EmptyState, ErrorState, date, errorText, text } from './ui';

type PmSubTab = 'issues' | 'prs';

const ISSUE_KINDS: readonly AcpPmIssueKind[] = ['task', 'requirement', 'bug', 'discussion'];
const PR_KINDS: readonly AcpPmPrKind[] = ['code', 'artifacts', 'report'];
const PR_STATES: readonly (AcpPmPrState | 'all')[] = ['all', 'open', 'approved', 'changes_requested', 'draft', 'merged', 'closed'];

function issueKindLabel(kind: AcpPmIssueKind): string {
    return {
        task: text('任务', 'Task'),
        requirement: text('需求', 'Requirement'),
        bug: text('缺陷', 'Bug'),
        discussion: text('讨论', 'Discussion'),
    }[kind];
}

function issueStateLabel(state: 'open' | 'closed' | 'all'): string {
    return {
        open: text('进行中', 'Open'),
        closed: text('已关闭', 'Closed'),
        all: text('全部', 'All'),
    }[state];
}

function prKindLabel(kind: AcpPmPrKind): string {
    return {
        code: text('代码', 'Code'),
        artifacts: text('产物包', 'Artifacts'),
        report: text('报告', 'Report'),
    }[kind];
}

function prStateLabel(state: AcpPmPrState | 'all'): string {
    return {
        all: text('全部', 'All'),
        draft: text('草稿', 'Draft'),
        open: text('待评审', 'Open'),
        changes_requested: text('待修改', 'Changes req.'),
        approved: text('已通过', 'Approved'),
        merged: text('已合并', 'Merged'),
        closed: text('已关闭', 'Closed'),
    }[state];
}

function verdictLabel(verdict: AcpPmPrVerdict): string {
    return {
        comment: text('评论', 'Comment'),
        approve: text('通过', 'Approve'),
        request_changes: text('退回修改', 'Request changes'),
    }[verdict];
}

function authorKindLabel(kind: 'person' | 'agent' | 'system'): string {
    return {
        person: text('人类', 'Person'),
        agent: text('智能体', 'Agent'),
        system: text('系统', 'System'),
    }[kind];
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function scopeDisplayName(scope: AcpPmScope): string {
    return scope.label || scope.scopeRoot.split('/').filter(Boolean).pop() || scope.scopeRoot;
}

function sortScopesHierarchically(scopes: readonly AcpPmScope[]): AcpPmScope[] {
    const byRoot = new Map(scopes.map(s => [s.scopeRoot, s]));
    const children = new Map<string | null, AcpPmScope[]>();
    for (const s of scopes) {
        const parentKey = s.parentScopeRoot && byRoot.has(s.parentScopeRoot) ? s.parentScopeRoot : null;
        const list = children.get(parentKey) ?? [];
        list.push(s);
        children.set(parentKey, list);
    }
    for (const list of children.values()) {
        list.sort((a, b) => scopeDisplayName(a).localeCompare(scopeDisplayName(b)));
    }
    const ordered: AcpPmScope[] = [];
    const visited = new Set<string>();
    const walk = (parentKey: string | null, depth: number) => {
        for (const node of children.get(parentKey) ?? []) {
            if (visited.has(node.scopeRoot)) continue;
            visited.add(node.scopeRoot);
            ordered.push({ ...node, depth: node.depth ?? depth });
            walk(node.scopeRoot, depth + 1);
        }
    };
    walk(null, 0);
    for (const s of scopes) {
        if (!visited.has(s.scopeRoot)) ordered.push(s);
    }
    return ordered;
}

function PrPayloadCard({ kind, payload, deliveryDigest }: { kind: AcpPmPrKind; payload: Record<string, unknown>; deliveryDigest: string | null }) {
    if (kind === 'code' && payload.code && typeof payload.code === 'object') {
        const code = payload.code as Record<string, unknown>;
        return (
            <div class="acp-pm-payload">
                <div class="acp-pm-section-title">{text('代码交付信息', 'Code payload')}</div>
                <dl class="acp-pm-kv">
                    {typeof code.branch === 'string' && (<><dt>{text('分支', 'Branch')}</dt><dd><code>{code.branch}</code> → <code>{String(code.baseBranch ?? '')}</code></dd></>)}
                    {typeof code.commitSha === 'string' && (<><dt>Commit</dt><dd><code>{code.commitSha}</code></dd></>)}
                    {typeof code.diffStat === 'string' && (<><dt>Diff</dt><dd>{code.diffStat}</dd></>)}
                    {typeof code.worktreePath === 'string' && (<><dt>Worktree</dt><dd><code>{code.worktreePath}</code></dd></>)}
                </dl>
            </div>
        );
    }
    if (kind === 'artifacts' && payload.artifacts && typeof payload.artifacts === 'object') {
        const artifacts = payload.artifacts as { files?: Array<{ path: string; sha256: string; sizeBytes: number; mediaType?: string }> };
        const files = Array.isArray(artifacts.files) ? artifacts.files : [];
        return (
            <div class="acp-pm-payload">
                <div class="acp-pm-section-title">
                    {text('产物清单', 'Artifacts')} ({files.length})
                    {deliveryDigest && <code class="acp-pm-digest" title={deliveryDigest}>digest: {deliveryDigest.slice(0, 12)}…</code>}
                </div>
                {files.length > 0 && (
                    <ul class="acp-pm-file-list">
                        {files.map(file => (
                            <li key={file.path}>
                                <code>{file.path}</code>
                                <span class="acp-muted">{formatBytes(file.sizeBytes)}{file.mediaType ? ` · ${file.mediaType}` : ''}</span>
                                <code class="acp-pm-sha" title={file.sha256}>{file.sha256.slice(0, 10)}</code>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        );
    }
    if (kind === 'report' && payload.report && typeof payload.report === 'object') {
        const report = payload.report as { reportPaths?: string[] };
        const paths = Array.isArray(report.reportPaths) ? report.reportPaths : [];
        if (paths.length === 0) return null;
        return (
            <div class="acp-pm-payload">
                <div class="acp-pm-section-title">{text('关联报告路径', 'Report paths')}</div>
                <ul class="acp-pm-file-list">
                    {paths.map(p => <li key={p}><code>{p}</code></li>)}
                </ul>
            </div>
        );
    }
    return null;
}

export function PmModule(props: { refreshKey?: number; onOpenTask?: (jobId: string) => void }) {
    const [scopesData, setScopesData] = useState<AcpPmScopeList | null>(null);
    const [scopesError, setScopesError] = useState('');
    const [includeArchived, setIncludeArchived] = useState(false);
    const [scopeFilter, setScopeFilter] = useState('');
    const [selectedScope, setSelectedScope] = useState<string>('');
    const [scopeMode, setScopeMode] = useState<AcpPmScopeMode>('subtree');

    const [subTab, setSubTab] = useState<PmSubTab>('issues');
    const [issueState, setIssueState] = useState<'open' | 'closed' | 'all'>('open');
    const [issueKind, setIssueKind] = useState<AcpPmIssueKind | ''>('');
    const [prState, setPrState] = useState<AcpPmPrState | 'all'>('all');
    const [prKind, setPrKind] = useState<AcpPmPrKind | ''>('');

    const [issues, setIssues] = useState<AcpPmIssueSummary[]>([]);
    const [issuesTotal, setIssuesTotal] = useState(0);
    const [issuesLoading, setIssuesLoading] = useState(false);
    const [issuesError, setIssuesError] = useState('');

    const [prs, setPrs] = useState<AcpPmPrSummary[]>([]);
    const [prsTotal, setPrsTotal] = useState(0);
    const [prsLoading, setPrsLoading] = useState(false);
    const [prsError, setPrsError] = useState('');

    const [selectedIssueId, setSelectedIssueId] = useState<string>('');
    const [issueDetail, setIssueDetail] = useState<AcpPmIssueDetail | null>(null);
    const [issueDetailLoading, setIssueDetailLoading] = useState(false);
    const [issueDetailError, setIssueDetailError] = useState('');

    const [selectedPrId, setSelectedPrId] = useState<string>('');
    const [prDetail, setPrDetail] = useState<AcpPmPrDetail | null>(null);
    const [prDetailLoading, setPrDetailLoading] = useState(false);
    const [prDetailError, setPrDetailError] = useState('');

    const [localTick, setLocalTick] = useState(0);
    const reloadAll = useCallback(() => setLocalTick(t => t + 1), []);

    // Create Issue form state
    const [creatingIssue, setCreatingIssue] = useState(false);
    const [newIssueScope, setNewIssueScope] = useState('');
    const [newIssueTitle, setNewIssueTitle] = useState('');
    const [newIssueKind, setNewIssueKind] = useState<AcpPmIssueKind>('task');
    const [newIssueLabels, setNewIssueLabels] = useState('');
    const [newIssueCriteria, setNewIssueCriteria] = useState('');
    const [newIssueBody, setNewIssueBody] = useState('');
    const [createBusy, setCreateBusy] = useState(false);
    const [createError, setCreateError] = useState('');

    // Issue action forms
    const [issueCommentSummary, setIssueCommentSummary] = useState('');
    const [issueCommentBody, setIssueCommentBody] = useState('');
    const [issueActionBusy, setIssueActionBusy] = useState(false);
    const [issueActionError, setIssueActionError] = useState('');

    // PR action forms
    const [prVerdict, setPrVerdict] = useState<AcpPmPrVerdict>('comment');
    const [prReviewSummary, setPrReviewSummary] = useState('');
    const [prReviewBody, setPrReviewBody] = useState('');
    const [prAutoCloseIssues, setPrAutoCloseIssues] = useState(true);
    const [prActionBusy, setPrActionBusy] = useState(false);
    const [prActionError, setPrActionError] = useState('');

    // Load scopes
    useEffect(() => {
        let dead = false;
        setScopesError('');
        acpPmService.scopes({ includeArchived })
            .then(data => { if (!dead) setScopesData(data); })
            .catch(err => { if (!dead) setScopesError(errorText(err)); });
        return () => { dead = true; };
    }, [includeArchived, props.refreshKey, localTick]);

    const orderedScopes = useMemo(() => sortScopesHierarchically(scopesData?.scopes ?? []), [scopesData]);
    const activeScopes = useMemo(() => orderedScopes.filter(s => s.status === 'active'), [orderedScopes]);
    const visibleScopes = useMemo(() => {
        const q = scopeFilter.trim().toLowerCase();
        if (!q) return orderedScopes;
        return orderedScopes.filter(s =>
            scopeDisplayName(s).toLowerCase().includes(q) || s.scopeRoot.toLowerCase().includes(q)
        );
    }, [orderedScopes, scopeFilter]);

    const selectedScopeRecord = useMemo(
        () => orderedScopes.find(s => s.scopeRoot === selectedScope) ?? null,
        [orderedScopes, selectedScope],
    );

    // Load issues
    useEffect(() => {
        if (subTab !== 'issues') return;
        let dead = false;
        setIssuesLoading(true);
        setIssuesError('');
        acpPmService.issues({
            ...(selectedScope ? { scopeRoot: selectedScope, scopeMode } : {}),
            state: issueState,
            ...(issueKind ? { kind: issueKind } : {}),
            includeArchived,
            limit: 100,
            offset: 0,
        })
            .then(res => {
                if (dead) return;
                setIssues(res.items ?? []);
                setIssuesTotal(res.total ?? 0);
            })
            .catch(err => { if (!dead) setIssuesError(errorText(err)); })
            .finally(() => { if (!dead) setIssuesLoading(false); });
        return () => { dead = true; };
    }, [subTab, selectedScope, scopeMode, issueState, issueKind, includeArchived, props.refreshKey, localTick]);

    // Load PRs
    useEffect(() => {
        if (subTab !== 'prs') return;
        let dead = false;
        setPrsLoading(true);
        setPrsError('');
        acpPmService.prs({
            ...(selectedScope ? { scopeRoot: selectedScope, scopeMode } : {}),
            state: prState,
            ...(prKind ? { kind: prKind } : {}),
            includeArchived,
            limit: 100,
            offset: 0,
        })
            .then(res => {
                if (dead) return;
                setPrs(res.items ?? []);
                setPrsTotal(res.total ?? 0);
            })
            .catch(err => { if (!dead) setPrsError(errorText(err)); })
            .finally(() => { if (!dead) setPrsLoading(false); });
        return () => { dead = true; };
    }, [subTab, selectedScope, scopeMode, prState, prKind, includeArchived, props.refreshKey, localTick]);

    // Load Issue detail
    useEffect(() => {
        if (!selectedIssueId) {
            setIssueDetail(null);
            setIssueDetailError('');
            return;
        }
        let dead = false;
        setIssueDetailLoading(true);
        setIssueDetailError('');
        acpPmService.issue(selectedIssueId)
            .then(detail => { if (!dead) setIssueDetail(detail); })
            .catch(err => { if (!dead) setIssueDetailError(errorText(err)); })
            .finally(() => { if (!dead) setIssueDetailLoading(false); });
        return () => { dead = true; };
    }, [selectedIssueId, props.refreshKey, localTick]);

    // Load PR detail
    useEffect(() => {
        if (!selectedPrId) {
            setPrDetail(null);
            setPrDetailError('');
            return;
        }
        let dead = false;
        setPrDetailLoading(true);
        setPrDetailError('');
        acpPmService.pr(selectedPrId)
            .then(detail => { if (!dead) setPrDetail(detail); })
            .catch(err => { if (!dead) setPrDetailError(errorText(err)); })
            .finally(() => { if (!dead) setPrDetailLoading(false); });
        return () => { dead = true; };
    }, [selectedPrId, props.refreshKey, localTick]);

    const openCreateIssue = () => {
        setCreatingIssue(true);
        setCreateError('');
        setNewIssueScope(selectedScope || activeScopes[0]?.scopeRoot || '');
        setNewIssueTitle('');
        setNewIssueKind('task');
        setNewIssueLabels('');
        setNewIssueCriteria('');
        setNewIssueBody('');
    };

    const submitCreateIssue = async (event: Event) => {
        event.preventDefault();
        const scopeRoot = newIssueScope.trim();
        const title = newIssueTitle.trim();
        if (!scopeRoot || !title) return;
        setCreateBusy(true);
        setCreateError('');
        try {
            const labels = newIssueLabels.split(/[,，]/).map(s => s.trim()).filter(Boolean);
            const acceptanceCriteria = newIssueCriteria.split('\n').map(s => s.trim()).filter(Boolean);
            const created = await acpPmService.createIssue({
                scopeRoot,
                title,
                kind: newIssueKind,
                ...(newIssueBody.trim() ? { body: newIssueBody } : {}),
                ...(labels.length > 0 ? { labels } : {}),
                ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
            }) as { issueId?: string; issue?: { issueId?: string } };
            setCreatingIssue(false);
            setSubTab('issues');
            const createdId = created?.issueId ?? created?.issue?.issueId;
            if (createdId) setSelectedIssueId(createdId);
            reloadAll();
        } catch (err) {
            setCreateError(errorText(err));
        } finally {
            setCreateBusy(false);
        }
    };

    const submitIssueComment = async (event: Event) => {
        event.preventDefault();
        if (!issueDetail || !issueCommentSummary.trim()) return;
        setIssueActionBusy(true);
        setIssueActionError('');
        try {
            await acpPmService.commentIssue(issueDetail.issue.issueId, {
                scopeRoot: issueDetail.issue.scopeRoot,
                summary: issueCommentSummary.trim(),
                ...(issueCommentBody.trim() ? { body: issueCommentBody } : {}),
            });
            setIssueCommentSummary('');
            setIssueCommentBody('');
            reloadAll();
        } catch (err) {
            setIssueActionError(errorText(err));
        } finally {
            setIssueActionBusy(false);
        }
    };

    const toggleIssueState = async () => {
        if (!issueDetail) return;
        const action = issueDetail.issue.state === 'open' ? 'close' : 'reopen';
        setIssueActionBusy(true);
        setIssueActionError('');
        try {
            await acpPmService.setIssueState(issueDetail.issue.issueId, action, {
                scopeRoot: issueDetail.issue.scopeRoot,
                ...(issueCommentSummary.trim() ? { summary: issueCommentSummary.trim() } : {}),
            });
            setIssueCommentSummary('');
            reloadAll();
        } catch (err) {
            setIssueActionError(errorText(err));
        } finally {
            setIssueActionBusy(false);
        }
    };

    const submitPrReview = async (event: Event) => {
        event.preventDefault();
        if (!prDetail || !prReviewSummary.trim()) return;
        setPrActionBusy(true);
        setPrActionError('');
        try {
            const pr = prDetail.pr;
            if (prVerdict === 'comment') {
                await acpPmService.commentPr(pr.prId, {
                    scopeRoot: pr.scopeRoot,
                    summary: prReviewSummary.trim(),
                    ...(prReviewBody.trim() ? { body: prReviewBody } : {}),
                });
            } else {
                await acpPmService.reviewPr(pr.prId, {
                    scopeRoot: pr.scopeRoot,
                    verdict: prVerdict,
                    summary: prReviewSummary.trim(),
                    ...(prReviewBody.trim() ? { body: prReviewBody } : {}),
                    expectedRevision: pr.revision,
                    ...(pr.deliveryDigest ? { expectedDeliveryDigest: pr.deliveryDigest } : {}),
                });
            }
            setPrReviewSummary('');
            setPrReviewBody('');
            reloadAll();
        } catch (err) {
            setPrActionError(errorText(err));
        } finally {
            setPrActionBusy(false);
        }
    };

    const mergeCurrentPr = async () => {
        if (!prDetail) return;
        setPrActionBusy(true);
        setPrActionError('');
        try {
            const pr = prDetail.pr;
            await acpPmService.mergePr(pr.prId, {
                scopeRoot: pr.scopeRoot,
                ...(prReviewSummary.trim() ? { summary: prReviewSummary.trim() } : {}),
                expectedRevision: pr.revision,
                ...(pr.deliveryDigest ? { expectedDeliveryDigest: pr.deliveryDigest } : {}),
                autoCloseIssues: prAutoCloseIssues,
            });
            setPrReviewSummary('');
            reloadAll();
        } catch (err) {
            setPrActionError(errorText(err));
        } finally {
            setPrActionBusy(false);
        }
    };

    const closeCurrentPr = async () => {
        if (!prDetail) return;
        setPrActionBusy(true);
        setPrActionError('');
        try {
            const pr = prDetail.pr;
            await acpPmService.closePr(pr.prId, {
                scopeRoot: pr.scopeRoot,
                ...(prReviewSummary.trim() ? { summary: prReviewSummary.trim() } : {}),
                expectedRevision: pr.revision,
            });
            setPrReviewSummary('');
            reloadAll();
        } catch (err) {
            setPrActionError(errorText(err));
        } finally {
            setPrActionBusy(false);
        }
    };

    const jumpToIssue = (issueId: string) => {
        setSubTab('issues');
        setSelectedIssueId(issueId);
    };

    const jumpToPr = (prId: string) => {
        setSubTab('prs');
        setSelectedPrId(prId);
    };

    const totals: AcpPmScopeCounts = scopesData?.totals ?? { issuesOpen: 0, issuesClosed: 0, prsOpen: 0, prsMerged: 0, prsTotal: 0 };
    const hasDetail = (subTab === 'issues' && Boolean(selectedIssueId)) || (subTab === 'prs' && Boolean(selectedPrId));

    return (
        <div class={`acp-pm-shell${hasDetail ? ' has-detail' : ''}`}>
            <aside class="acp-pm-scopes" aria-label={text('PM 项目作用域', 'PM scopes')}>
                <div class="acp-pm-scopes-head">
                    <h2>{text('项目空间', 'Projects')}</h2>
                    <span class="acp-muted acp-nums">{orderedScopes.length}</span>
                </div>
                <input
                    type="search"
                    class="acp-pm-scope-search"
                    placeholder={text('筛选项目名或路径…', 'Filter projects…')}
                    value={scopeFilter}
                    onInput={e => setScopeFilter(e.currentTarget.value)}
                />
                {scopesError && <ErrorState title={text('加载项目失败', 'Failed to load projects')} message={scopesError} onRetry={reloadAll} />}
                <div class="acp-pm-scope-list" role="listbox" aria-label={text('选择项目', 'Select project')}>
                    <button
                        type="button"
                        class={`acp-pm-scope-item${selectedScope === '' ? ' is-selected' : ''}`}
                        onClick={() => { setSelectedScope(''); setSelectedIssueId(''); setSelectedPrId(''); }}
                    >
                        <span class="acp-pm-scope-name">{text('全部项目', 'All projects')}</span>
                        <span class="acp-pm-scope-badges acp-nums">
                            {totals.issuesOpen > 0 && <span class="acp-pm-mini-badge is-issue" title={text('进行中 Issue', 'Open issues')}>#{totals.issuesOpen}</span>}
                            {totals.prsOpen > 0 && <span class="acp-pm-mini-badge is-pr" title={text('待处理 PR', 'Open PRs')}>!{totals.prsOpen}</span>}
                        </span>
                    </button>
                    {visibleScopes.map(scope => {
                        const counts = scopesData?.countsByScope?.[scope.scopeRoot];
                        const depth = Math.min(4, scope.depth ?? 0);
                        return (
                            <button
                                key={scope.scopeRoot}
                                type="button"
                                class={`acp-pm-scope-item${selectedScope === scope.scopeRoot ? ' is-selected' : ''}${scope.status === 'archived' ? ' is-archived' : ''}`}
                                style={{ paddingLeft: `${10 + depth * 14}px` }}
                                title={scope.scopeRoot}
                                onClick={() => { setSelectedScope(scope.scopeRoot); setSelectedIssueId(''); setSelectedPrId(''); }}
                            >
                                <span class="acp-pm-scope-name">{scopeDisplayName(scope)}</span>
                                <span class="acp-pm-scope-badges acp-nums">
                                    {counts && counts.issuesOpen > 0 && <span class="acp-pm-mini-badge is-issue" title={text('进行中 Issue', 'Open issues')}>#{counts.issuesOpen}</span>}
                                    {counts && counts.prsOpen > 0 && <span class="acp-pm-mini-badge is-pr" title={text('待处理 PR', 'Open PRs')}>!{counts.prsOpen}</span>}
                                </span>
                            </button>
                        );
                    })}
                </div>
                <label class="acp-pm-archived-toggle">
                    <input type="checkbox" checked={includeArchived} onChange={e => setIncludeArchived(e.currentTarget.checked)} />
                    <span>{text('显示已归档项目', 'Show archived')}</span>
                </label>
            </aside>

            <div class="acp-pm-main">
                <header class="acp-pm-toolbar">
                    <div class="acp-pm-toolbar-left">
                        <div class="acp-pm-subtabs" role="tablist">
                            <button type="button" role="tab" aria-selected={subTab === 'issues'} class={subTab === 'issues' ? 'is-active' : ''} onClick={() => setSubTab('issues')}>
                                {text('议题 Issues', 'Issues')}
                                <span class="acp-nums">{subTab === 'issues' ? issuesTotal : (selectedScope ? (scopesData?.countsByScope?.[selectedScope]?.issuesOpen ?? 0) : totals.issuesOpen)}</span>
                            </button>
                            <button type="button" role="tab" aria-selected={subTab === 'prs'} class={subTab === 'prs' ? 'is-active' : ''} onClick={() => setSubTab('prs')}>
                                {text('交付 PRs', 'PRs')}
                                <span class="acp-nums">{subTab === 'prs' ? prsTotal : (selectedScope ? (scopesData?.countsByScope?.[selectedScope]?.prsTotal ?? 0) : totals.prsTotal)}</span>
                            </button>
                        </div>
                        {selectedScopeRecord && (
                            <span class="acp-pm-scope-crumb" title={selectedScopeRecord.scopeRoot}>
                                {scopeDisplayName(selectedScopeRecord)}
                            </span>
                        )}
                    </div>
                    <div class="acp-pm-toolbar-right">
                        {selectedScope && (
                            <label class="acp-pm-inline-check">
                                <input
                                    type="checkbox"
                                    checked={scopeMode === 'subtree'}
                                    onChange={e => setScopeMode(e.currentTarget.checked ? 'subtree' : 'self')}
                                />
                                <span>{text('含子项目', 'Include sub-scopes')}</span>
                            </label>
                        )}
                        <button
                            type="button"
                            class="acp-button acp-primary"
                            disabled={activeScopes.length === 0}
                            onClick={openCreateIssue}
                        >
                            {text('+ 新建 Issue', '+ New Issue')}
                        </button>
                    </div>
                </header>

                {creatingIssue && (
                    <form class="acp-pm-create-card" onSubmit={submitCreateIssue}>
                        <div class="acp-pm-create-head">
                            <h3>{text('新建项目 Issue', 'Create Project Issue')}</h3>
                            <button type="button" class="acp-button" onClick={() => setCreatingIssue(false)}>{text('取消', 'Cancel')}</button>
                        </div>
                        <div class="acp-pm-form-grid">
                            <label>
                                {text('所属项目', 'Project scope')}
                                <select value={newIssueScope} onChange={e => setNewIssueScope(e.currentTarget.value)} required>
                                    {activeScopes.map(s => (
                                        <option key={s.scopeRoot} value={s.scopeRoot}>
                                            {'  '.repeat(s.depth ?? 0)}{scopeDisplayName(s)} ({s.scopeRoot})
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <label>
                                {text('类型', 'Kind')}
                                <select value={newIssueKind} onChange={e => setNewIssueKind(e.currentTarget.value as AcpPmIssueKind)}>
                                    {ISSUE_KINDS.map(k => <option key={k} value={k}>{issueKindLabel(k)}</option>)}
                                </select>
                            </label>
                        </div>
                        <label>
                            {text('标题', 'Title')}
                            <input type="text" required maxLength={200} value={newIssueTitle} onInput={e => setNewIssueTitle(e.currentTarget.value)} placeholder={text('简明描述需求或问题', 'Concise issue title')} />
                        </label>
                        <div class="acp-pm-form-grid">
                            <label>
                                {text('标签（逗号分隔）', 'Labels (comma-separated)')}
                                <input type="text" value={newIssueLabels} onInput={e => setNewIssueLabels(e.currentTarget.value)} placeholder="frontend, mvp" />
                            </label>
                            <label>
                                {text('验收标准（每行一条）', 'Acceptance criteria (one per line)')}
                                <textarea rows={2} value={newIssueCriteria} onInput={e => setNewIssueCriteria(e.currentTarget.value)} placeholder={text('例如：页面可查看并评论 Issue', 'e.g. Page lists and comments on issues')} />
                            </label>
                        </div>
                        <label>
                            {text('详细说明（支持 Markdown）', 'Description (Markdown)')}
                            <textarea rows={4} value={newIssueBody} onInput={e => setNewIssueBody(e.currentTarget.value)} placeholder={text('背景、边界与上下文…', 'Background, scope, and context…')} />
                        </label>
                        {createError && <p class="acp-decision-error" role="alert">{createError}</p>}
                        <div class="acp-pm-form-actions">
                            <button type="submit" class="acp-button acp-primary" disabled={createBusy || !newIssueTitle.trim() || !newIssueScope.trim()}>
                                {createBusy ? text('创建中…', 'Creating…') : text('创建 Issue', 'Create Issue')}
                            </button>
                        </div>
                    </form>
                )}

                <div class="acp-pm-filters">
                    {subTab === 'issues' ? (
                        <>
                            <div class="acp-pm-pill-group">
                                {(['open', 'closed', 'all'] as const).map(st => (
                                    <button key={st} type="button" aria-pressed={issueState === st} onClick={() => setIssueState(st)}>
                                        {issueStateLabel(st)}
                                    </button>
                                ))}
                            </div>
                            <select class="acp-pm-select" aria-label={text('按类型筛选', 'Filter by kind')} value={issueKind} onChange={e => setIssueKind(e.currentTarget.value as AcpPmIssueKind | '')}>
                                <option value="">{text('全部类型', 'All kinds')}</option>
                                {ISSUE_KINDS.map(k => <option key={k} value={k}>{issueKindLabel(k)}</option>)}
                            </select>
                        </>
                    ) : (
                        <>
                            <div class="acp-pm-pill-group">
                                {PR_STATES.map(st => (
                                    <button key={st} type="button" aria-pressed={prState === st} onClick={() => setPrState(st)}>
                                        {prStateLabel(st)}
                                    </button>
                                ))}
                            </div>
                            <select class="acp-pm-select" aria-label={text('按载体筛选', 'Filter by kind')} value={prKind} onChange={e => setPrKind(e.currentTarget.value as AcpPmPrKind | '')}>
                                <option value="">{text('全部载体', 'All kinds')}</option>
                                {PR_KINDS.map(k => <option key={k} value={k}>{prKindLabel(k)}</option>)}
                            </select>
                        </>
                    )}
                </div>

                <div class="acp-pm-split">
                    <div class="acp-pm-list-pane">
                        {subTab === 'issues' ? (
                            issuesError ? <ErrorState title={text('加载 Issue 失败', 'Failed to load issues')} message={issuesError} onRetry={reloadAll} /> :
                            issuesLoading && issues.length === 0 ? <p class="acp-muted acp-pm-pad">{text('正在加载 Issue…', 'Loading issues…')}</p> :
                            issues.length === 0 ? (
                                <EmptyState
                                    title={text('暂无符合条件的 Issue', 'No matching issues')}
                                    description={orderedScopes.length === 0
                                        ? text('还没有登记任何 PM 项目空间。请先通过 dsh-superagent 或 acp-service pm scope register 登记项目目录。', 'No PM scopes are registered yet.')
                                        : text('可切换状态筛选或点击右上角「+ 新建 Issue」发起一条项目议题。', 'Switch filters or click "+ New Issue" to create one.')}
                                />
                            ) : (
                                <ul class="acp-pm-list">
                                    {issues.map(item => (
                                        <li key={item.issueId}>
                                            <button
                                                type="button"
                                                class={`acp-pm-row${selectedIssueId === item.issueId ? ' is-selected' : ''}`}
                                                onClick={() => setSelectedIssueId(item.issueId)}
                                            >
                                                <div class="acp-pm-row-top">
                                                    <span class={`acp-pm-state is-${item.state}`}>{issueStateLabel(item.state)}</span>
                                                    <code class="acp-pm-ref">{item.shortRef ?? `#${item.number}`}</code>
                                                    <span class="acp-pm-kind">{issueKindLabel(item.kind)}</span>
                                                    {item.scopeLabel && <span class="acp-pm-scope-tag">{item.scopeLabel}</span>}
                                                    <span class="acp-pm-time">{date(item.updatedAt)}</span>
                                                </div>
                                                <div class="acp-pm-row-title">{item.title}</div>
                                                <div class="acp-pm-row-meta">
                                                    <span>{authorKindLabel(item.authorKind)} · {item.authorId}</span>
                                                    {item.commentCount > 0 && <span>{text(`${item.commentCount} 条评论`, `${item.commentCount} comments`)}</span>}
                                                    {item.labels.map(lb => <span key={lb} class="acp-pm-label">{lb}</span>)}
                                                </div>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )
                        ) : (
                            prsError ? <ErrorState title={text('加载 PR 失败', 'Failed to load PRs')} message={prsError} onRetry={reloadAll} /> :
                            prsLoading && prs.length === 0 ? <p class="acp-muted acp-pm-pad">{text('正在加载 PR…', 'Loading PRs…')}</p> :
                            prs.length === 0 ? (
                                <EmptyState
                                    title={text('暂无符合条件的 PR', 'No matching PRs')}
                                    description={text('PM 或协作成员通过 pr(action="open") 提交代码、产物包或报告交付后，会出现在这里供审阅与合并。', 'PRs opened via the pr tool appear here for review and merge.')}
                                />
                            ) : (
                                <ul class="acp-pm-list">
                                    {prs.map(item => (
                                        <li key={item.prId}>
                                            <button
                                                type="button"
                                                class={`acp-pm-row${selectedPrId === item.prId ? ' is-selected' : ''}`}
                                                onClick={() => setSelectedPrId(item.prId)}
                                            >
                                                <div class="acp-pm-row-top">
                                                    <span class={`acp-pm-state is-${item.state}`}>{prStateLabel(item.state)}</span>
                                                    <code class="acp-pm-ref">{item.shortRef ?? `!${item.number}`}</code>
                                                    <span class="acp-pm-kind">{prKindLabel(item.kind)}</span>
                                                    <span class="acp-pm-rev">rev {item.revision}</span>
                                                    {item.scopeLabel && <span class="acp-pm-scope-tag">{item.scopeLabel}</span>}
                                                    <span class="acp-pm-time">{date(item.updatedAt)}</span>
                                                </div>
                                                <div class="acp-pm-row-title">{item.title}</div>
                                                {item.summary && <div class="acp-pm-row-summary">{item.summary}</div>}
                                                <div class="acp-pm-row-meta">
                                                    <span>{authorKindLabel(item.authorKind)} · {item.authorId}</span>
                                                    {item.latestVerdict && <span class={`acp-pm-verdict is-${item.latestVerdict}`}>{verdictLabel(item.latestVerdict)}</span>}
                                                    {item.commentCount > 0 && <span>{text(`${item.commentCount} 条评论`, `${item.commentCount} comments`)}</span>}
                                                </div>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )
                        )}
                    </div>

                    <div class="acp-pm-detail-pane">
                        {subTab === 'issues' ? (
                            !selectedIssueId ? (
                                <div class="acp-pm-detail-empty">
                                    <p class="acp-muted">{text('从左侧选择一条 Issue 查看详情、关联 PR 与评论时间线。', 'Select an issue to inspect details, linked PRs, and comments.')}</p>
                                </div>
                            ) : issueDetailError ? (
                                <ErrorState title={text('加载 Issue 详情失败', 'Failed to load issue')} message={issueDetailError} onRetry={reloadAll} />
                            ) : issueDetailLoading && !issueDetail ? (
                                <p class="acp-muted acp-pm-pad">{text('正在加载详情…', 'Loading detail…')}</p>
                            ) : issueDetail ? (
                                <article class="acp-pm-detail">
                                    <div class="acp-pm-detail-head">
                                        <button type="button" class="acp-button acp-pm-back-btn" onClick={() => setSelectedIssueId('')}>
                                            {text('← 返回列表', '← Back')}
                                        </button>
                                        <div class="acp-pm-detail-badges">
                                            <span class={`acp-pm-state is-${issueDetail.issue.state}`}>{issueStateLabel(issueDetail.issue.state)}</span>
                                            <code class="acp-pm-ref">#{issueDetail.issue.number}</code>
                                            <span class="acp-pm-kind">{issueKindLabel(issueDetail.issue.kind)}</span>
                                            <span class="acp-muted">{issueDetail.issue.issueId}</span>
                                        </div>
                                        <h3>{issueDetail.issue.title}</h3>
                                        <div class="acp-pm-detail-meta">
                                            <span>{authorKindLabel(issueDetail.issue.authorKind)} · {issueDetail.issue.authorId}</span>
                                            <span>{text('更新于', 'Updated')} {date(issueDetail.issue.updatedAt)}</span>
                                            <span title={issueDetail.issue.scopeRoot}>{issueDetail.issue.scopeRoot}</span>
                                        </div>
                                        {issueDetail.issue.labels.length > 0 && (
                                            <div class="acp-pm-label-row">
                                                {issueDetail.issue.labels.map(lb => <span key={lb} class="acp-pm-label">{lb}</span>)}
                                            </div>
                                        )}
                                        <div class="acp-pm-detail-actions">
                                            <button type="button" class="acp-button" disabled={issueActionBusy} onClick={toggleIssueState}>
                                                {issueDetail.issue.state === 'open' ? text('关闭 Issue', 'Close issue') : text('重新打开', 'Reopen issue')}
                                            </button>
                                        </div>
                                    </div>

                                    {issueDetail.body.trim() && (
                                        <section class="acp-pm-section">
                                            <div class="acp-pm-section-title">{text('详细说明', 'Description')}</div>
                                            <LazyMd source={issueDetail.body} class="acp-pm-md" />
                                        </section>
                                    )}

                                    {issueDetail.issue.acceptanceCriteria.length > 0 && (
                                        <section class="acp-pm-section">
                                            <div class="acp-pm-section-title">{text('验收标准', 'Acceptance criteria')}</div>
                                            <ul class="acp-pm-checklist">
                                                {issueDetail.issue.acceptanceCriteria.map((c, idx) => <li key={idx}>{c}</li>)}
                                            </ul>
                                        </section>
                                    )}

                                    {issueDetail.linkedPrs.length > 0 && (
                                        <section class="acp-pm-section">
                                            <div class="acp-pm-section-title">{text('关联 PR', 'Linked PRs')} ({issueDetail.linkedPrs.length})</div>
                                            <ul class="acp-pm-link-list">
                                                {issueDetail.linkedPrs.map(lp => (
                                                    <li key={lp.prId}>
                                                        <button type="button" class="acp-link-button" onClick={() => jumpToPr(lp.prId)}>
                                                            <span class={`acp-pm-state is-${lp.state}`}>{prStateLabel(lp.state)}</span>
                                                            <code>{lp.shortRef}</code>
                                                            <span>{lp.title}</span>
                                                            <span class="acp-muted">({lp.relation})</span>
                                                        </button>
                                                    </li>
                                                ))}
                                            </ul>
                                        </section>
                                    )}

                                    {issueDetail.links.length > 0 && (
                                        <section class="acp-pm-section">
                                            <div class="acp-pm-section-title">{text('依赖与关联', 'Links')}</div>
                                            <ul class="acp-pm-link-list">
                                                {issueDetail.links.map((lk, idx) => (
                                                    <li key={`${lk.toId}-${idx}`}>
                                                        <button type="button" class="acp-link-button" onClick={() => jumpToIssue(lk.toId)}>
                                                            <span class="acp-pm-kind">{lk.relation}</span>
                                                            <code>{lk.toId}</code>
                                                        </button>
                                                    </li>
                                                ))}
                                            </ul>
                                        </section>
                                    )}

                                    <section class="acp-pm-section">
                                        <div class="acp-pm-section-title">{text('评论与进展', 'Comments')} ({issueDetail.comments.length})</div>
                                        {issueDetail.comments.length === 0 ? (
                                            <p class="acp-muted">{text('暂无评论。', 'No comments yet.')}</p>
                                        ) : (
                                            <ol class="acp-pm-comments">
                                                {issueDetail.comments.map(c => (
                                                    <li key={c.commentId} class="acp-pm-comment">
                                                        <div class="acp-pm-comment-head">
                                                            <strong>{authorKindLabel(c.authorKind)} · {c.authorId}</strong>
                                                            <span class="acp-muted">#{c.seq} · {date(c.createdAt)}</span>
                                                        </div>
                                                        <div class="acp-pm-comment-summary">{c.summary}</div>
                                                        {c.body.trim() && <LazyMd source={c.body} class="acp-pm-md" />}
                                                    </li>
                                                ))}
                                            </ol>
                                        )}

                                        <form class="acp-pm-reply-form" onSubmit={submitIssueComment}>
                                            <input
                                                type="text"
                                                required
                                                maxLength={400}
                                                placeholder={text('写一条精炼结论或评审意见（必填，≤400字）…', 'Concise comment summary (required, ≤400 chars)…')}
                                                value={issueCommentSummary}
                                                onInput={e => setIssueCommentSummary(e.currentTarget.value)}
                                            />
                                            <textarea
                                                rows={3}
                                                placeholder={text('可选：补充详细 Markdown 说明…', 'Optional Markdown details…')}
                                                value={issueCommentBody}
                                                onInput={e => setIssueCommentBody(e.currentTarget.value)}
                                            />
                                            {issueActionError && <p class="acp-decision-error" role="alert">{issueActionError}</p>}
                                            <div class="acp-pm-form-actions">
                                                <button type="submit" class="acp-button acp-primary" disabled={issueActionBusy || !issueCommentSummary.trim()}>
                                                    {issueActionBusy ? text('提交中…', 'Submitting…') : text('发表评论', 'Post comment')}
                                                </button>
                                            </div>
                                        </form>
                                    </section>
                                </article>
                            ) : null
                        ) : (
                            !selectedPrId ? (
                                <div class="acp-pm-detail-empty">
                                    <p class="acp-muted">{text('从左侧选择一条 PR 查看交付详情、评审记录与合并操作。', 'Select a PR to inspect delivery details, reviews, and merge actions.')}</p>
                                </div>
                            ) : prDetailError ? (
                                <ErrorState title={text('加载 PR 详情失败', 'Failed to load PR')} message={prDetailError} onRetry={reloadAll} />
                            ) : prDetailLoading && !prDetail ? (
                                <p class="acp-muted acp-pm-pad">{text('正在加载 PR 详情…', 'Loading PR detail…')}</p>
                            ) : prDetail ? (
                                <article class="acp-pm-detail">
                                    <div class="acp-pm-detail-head">
                                        <button type="button" class="acp-button acp-pm-back-btn" onClick={() => setSelectedPrId('')}>
                                            {text('← 返回列表', '← Back')}
                                        </button>
                                        <div class="acp-pm-detail-badges">
                                            <span class={`acp-pm-state is-${prDetail.pr.state}`}>{prStateLabel(prDetail.pr.state)}</span>
                                            <code class="acp-pm-ref">!{prDetail.pr.number}</code>
                                            <span class="acp-pm-kind">{prKindLabel(prDetail.pr.kind)}</span>
                                            <span class="acp-pm-rev">rev {prDetail.pr.revision}</span>
                                            <span class="acp-muted">{prDetail.pr.prId}</span>
                                        </div>
                                        <h3>{prDetail.pr.title}</h3>
                                        <div class="acp-pm-detail-meta">
                                            <span>{authorKindLabel(prDetail.pr.authorKind)} · {prDetail.pr.authorId}</span>
                                            <span>{text('更新于', 'Updated')} {date(prDetail.pr.updatedAt)}</span>
                                            {prDetail.pr.todoId && <span>Todo: <code>{prDetail.pr.todoId}</code></span>}
                                            {prDetail.pr.jobId && props.onOpenTask && (
                                                <button type="button" class="acp-link-button" onClick={() => props.onOpenTask?.(prDetail.pr.jobId!)}>
                                                    {text('查看关联任务', 'Open task')} ({prDetail.pr.jobId.slice(0, 8)}) →
                                                </button>
                                            )}
                                        </div>
                                        {prDetail.pr.summary && <p class="acp-pm-pr-summary-box">{prDetail.pr.summary}</p>}
                                    </div>

                                    <PrPayloadCard kind={prDetail.pr.kind} payload={prDetail.pr.payload} deliveryDigest={prDetail.pr.deliveryDigest} />

                                    {prDetail.body.trim() && (
                                        <section class="acp-pm-section">
                                            <div class="acp-pm-section-title">{text('交付说明', 'Delivery notes')}</div>
                                            <LazyMd source={prDetail.body} class="acp-pm-md" />
                                        </section>
                                    )}

                                    {prDetail.linkedIssues.length > 0 && (
                                        <section class="acp-pm-section">
                                            <div class="acp-pm-section-title">{text('关联 Issue', 'Linked issues')} ({prDetail.linkedIssues.length})</div>
                                            <ul class="acp-pm-link-list">
                                                {prDetail.linkedIssues.map(li => (
                                                    <li key={li.issueId}>
                                                        <button type="button" class="acp-link-button" onClick={() => jumpToIssue(li.issueId)}>
                                                            <span class={`acp-pm-state is-${li.state}`}>{issueStateLabel(li.state)}</span>
                                                            <code>{li.shortRef}</code>
                                                            <span>{li.title}</span>
                                                            <span class="acp-muted">({li.relation})</span>
                                                        </button>
                                                    </li>
                                                ))}
                                            </ul>
                                        </section>
                                    )}

                                    <section class="acp-pm-section">
                                        <div class="acp-pm-section-title">{text('评审与评论', 'Reviews & comments')} ({prDetail.comments.length})</div>
                                        {prDetail.comments.length === 0 ? (
                                            <p class="acp-muted">{text('暂无评审或评论。', 'No reviews or comments yet.')}</p>
                                        ) : (
                                            <ol class="acp-pm-comments">
                                                {prDetail.comments.map(c => (
                                                    <li key={c.commentId} class="acp-pm-comment">
                                                        <div class="acp-pm-comment-head">
                                                            <strong>{authorKindLabel(c.authorKind)} · {c.authorId}</strong>
                                                            {c.verdict && <span class={`acp-pm-verdict is-${c.verdict}`}>{verdictLabel(c.verdict)}</span>}
                                                            <span class="acp-muted">#{c.seq} · {date(c.createdAt)}</span>
                                                        </div>
                                                        <div class="acp-pm-comment-summary">{c.summary}</div>
                                                        {c.body.trim() && <LazyMd source={c.body} class="acp-pm-md" />}
                                                    </li>
                                                ))}
                                            </ol>
                                        )}

                                        {prDetail.pr.state !== 'merged' && prDetail.pr.state !== 'closed' && (
                                            <form class="acp-pm-reply-form" onSubmit={submitPrReview}>
                                                <div class="acp-pm-verdict-bar">
                                                    {(['comment', 'approve', 'request_changes'] as const).map(v => (
                                                        <label key={v} class={`acp-pm-verdict-choice${prVerdict === v ? ' is-selected' : ''}`}>
                                                            <input type="radio" name="pr-verdict" value={v} checked={prVerdict === v} onChange={() => setPrVerdict(v)} />
                                                            <span>{verdictLabel(v)}</span>
                                                        </label>
                                                    ))}
                                                </div>
                                                <input
                                                    type="text"
                                                    required
                                                    maxLength={400}
                                                    placeholder={text('评审摘要或评论（必填，≤400字）…', 'Review summary or comment (required, ≤400 chars)…')}
                                                    value={prReviewSummary}
                                                    onInput={e => setPrReviewSummary(e.currentTarget.value)}
                                                />
                                                <textarea
                                                    rows={3}
                                                    placeholder={text('可选：详细 Markdown 评审意见…', 'Optional Markdown review notes…')}
                                                    value={prReviewBody}
                                                    onInput={e => setPrReviewBody(e.currentTarget.value)}
                                                />
                                                {prActionError && <p class="acp-decision-error" role="alert">{prActionError}</p>}
                                                <div class="acp-pm-form-actions acp-pm-pr-actions">
                                                    <button type="submit" class="acp-button acp-primary" disabled={prActionBusy || !prReviewSummary.trim()}>
                                                        {prActionBusy ? text('提交中…', 'Submitting…') : text(`提交${verdictLabel(prVerdict)}`, `Submit ${verdictLabel(prVerdict)}`)}
                                                    </button>
                                                    <label class="acp-pm-inline-check">
                                                        <input type="checkbox" checked={prAutoCloseIssues} onChange={e => setPrAutoCloseIssues(e.currentTarget.checked)} />
                                                        <span>{text('合并时自动关闭关联 closes Issue', 'Auto-close linked issues on merge')}</span>
                                                    </label>
                                                    <button type="button" class="acp-button" disabled={prActionBusy} onClick={mergeCurrentPr}>
                                                        {text('合并 PR', 'Merge PR')}
                                                    </button>
                                                    <button type="button" class="acp-button" disabled={prActionBusy} onClick={closeCurrentPr}>
                                                        {text('关闭 PR', 'Close PR')}
                                                    </button>
                                                </div>
                                            </form>
                                        )}
                                    </section>
                                </article>
                            ) : null
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
