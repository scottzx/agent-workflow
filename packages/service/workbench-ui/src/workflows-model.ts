/**
 * Pure workflow-module logic: filtering, lifecycle projection and human-readable failures.
 *
 * No DOM, no `fetch`, no `location` — the Workflows module imports these and the node tests import the
 * same functions, so a lifecycle rule can never drift between the page and its regression.
 */
import type { AcpWorkflowRecord, AcpWorkflowVersionEntry } from './types.js';

export type WorkflowStageFilter = 'all' | 'formal' | 'trial';

/** The stage filter and keyword a person typed in the list toolbar. */
export interface WorkflowFilterInput {
    stage: WorkflowStageFilter;
    query: string;
}

/**
 * Filter by stage and keyword. The keyword matches `workflowId`, `name` and `description`
 * case-insensitively; the input order (already sorted by `workflowId` in the gateway) is preserved,
 * so the list never reshuffles between refreshes.
 */
export function filterWorkflows(
    workflows: readonly AcpWorkflowRecord[],
    input: WorkflowFilterInput
): AcpWorkflowRecord[] {
    const needle = input.query.trim().toLowerCase();
    return workflows.filter(workflow => {
        if (input.stage !== 'all' && workflow.lifecycle.currentLifecycle !== input.stage) return false;
        if (!needle) return true;
        return [workflow.workflowId, workflow.name, workflow.description].some(value =>
            (value ?? '').toLowerCase().includes(needle)
        );
    });
}

/** How the bytes on disk relate to the published formal version. */
export interface WorkflowVersionSummary {
    /** The disk bytes ARE the published formal version. */
    isDiskFormal: boolean;
    /** A formal version exists, but the disk bytes are not it. */
    hasDivergedFormal: boolean;
    /** Stored formal snapshots other than the one the pointer currently names, newest first. */
    rollbackCandidates: AcpWorkflowVersionEntry[];
}

/**
 * Project the version ledger for the detail panel.
 *
 * `rollbackCandidates` are the formal snapshots the pointer does NOT currently name: rolling back to
 * the current one is a no-op, so offering it would be misleading. Snapshots are deduplicated by
 * digest (a digest promoted twice is still one version) and ordered by `createdAt` descending.
 */
export function summarizeWorkflowVersions(record: AcpWorkflowRecord): WorkflowVersionSummary {
    const { digest, lifecycle } = record;
    const formalDigest = lifecycle.formalDigest;
    const isDiskFormal = Boolean(formalDigest) && formalDigest === digest;
    const hasDivergedFormal = Boolean(formalDigest) && formalDigest !== digest;
    const seen = new Set<string>([formalDigest ?? '']);
    const rollbackCandidates: AcpWorkflowVersionEntry[] = [];
    for (const version of lifecycle.versions) {
        if (version.lifecycle !== 'formal') continue;
        if (version.digest === formalDigest || seen.has(version.digest)) continue;
        seen.add(version.digest);
        rollbackCandidates.push(version);
    }
    rollbackCandidates.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { isDiskFormal, hasDivergedFormal, rollbackCandidates };
}

/** The parts of an API failure this module reasons about, read structurally so it stays dependency-free. */
interface ErrorFacts {
    status?: number;
    code?: string;
    message: string;
}

function errorFacts(error: unknown): ErrorFacts {
    if (error && typeof error === 'object') {
        const candidate = error as { status?: unknown; code?: unknown; message?: unknown };
        const status = typeof candidate.status === 'number' ? candidate.status : undefined;
        const code = typeof candidate.code === 'string' ? candidate.code : undefined;
        const message = typeof candidate.message === 'string' ? candidate.message : '';
        return { ...(status === undefined ? {} : { status }), ...(code ? { code } : {}), message };
    }
    return { message: typeof error === 'string' ? error : '' };
}

/** Drop a leading HTTP status from backend text so a raw `409` never reaches the page as the whole answer. */
function withoutStatus(message: string): string {
    return message.replace(/^\s*(?:HTTP\s*)?[1-5]\d{2}\s*[:·-]?\s*/i, '').trim();
}

/**
 * Friendly bilingual copy for a workflow read / version-decision failure.
 *
 * The three failures a person can actually hit are named explicitly (page-only click, missing
 * workflow, corrupted version ledger). Anything else degrades to a generic sentence plus the
 * backend detail with its leading status code stripped — never a bare `403` / `409`.
 */
export function workflowErrorMessage(error: unknown, lang: 'zh-CN' | 'en' = 'zh-CN'): string {
    const text = (zh: string, en: string) => (lang === 'zh-CN' ? zh : en);
    const { status, code, message } = errorFacts(error);
    if (code === 'page_action_required' || status === 403) {
        return text(
            '升为正式版和回滚正式版只能由人在工作台页面点击完成，脚本或智能体发起的请求会被拒绝。请在本页操作。',
            'Promoting and rolling back a production version can only be done by a person on this page; scripted or agent requests are refused.'
        );
    }
    if (status === 404 || code === 'not_found') {
        return text(
            '找不到这个工作流。它可能已被删除或改名，请刷新列表后重新选择。',
            'That workflow was not found. It may have been deleted or renamed; refresh the list and pick again.'
        );
    }
    if (status === 409) {
        return text(
            '版本快照账本（workflow-versions.json）已损坏：快照内容与记录的摘要不一致，读写被安全拒绝。请先修复或恢复该版本账本文件，再重试。',
            'The version ledger (workflow-versions.json) is corrupted: a stored snapshot no longer matches its recorded digest, so reads and writes are refused. Repair or restore that file, then retry.'
        );
    }
    const detail = withoutStatus(message);
    const fallback = text('工作流读写失败，请稍后重试。', 'The workflow request failed. Try again.');
    return detail ? `${fallback}${text('（', ' (')}${detail}${text('）', ')')}` : fallback;
}
