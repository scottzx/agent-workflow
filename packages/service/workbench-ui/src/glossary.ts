/**
 * Single-point L1 user-facing terminology helpers for the workbench UI.
 *
 * Maps frozen L3 protocol identifiers (`channel`, `process_request`, `ticket`, `proposal`,
 * `handoff`, `convention`) to plain bilingual labels defined in `docs/glossary.md`, without
 * altering any wire protocol, RPC method name or URL hash route.
 */
import type { AcpApprovalItem, AcpApprovalKind } from './types.js';

export type GlossaryLanguage = 'zh-CN' | 'en';

export type ProposalKind = NonNullable<AcpApprovalItem['proposalKind']>;

const GOVERNANCE_PROPOSAL_KINDS = new Set<ProposalKind>([
    'eval_change',
    'permission_escalation',
    'promote_formal',
]);

const pick = (lang: GlossaryLanguage, zh: string, en: string) => (lang === 'zh-CN' ? zh : en);

/** Whether a proposal is a high-risk two-key governance change rather than a regular rule suggestion. */
export function isGovernanceProposalKind(kind?: ProposalKind): boolean {
    return Boolean(kind && GOVERNANCE_PROPOSAL_KINDS.has(kind));
}

/** Human-readable release stage label for `trial` / `formal` (never called "channel" in UI). */
export function stageLabel(stage: string | undefined, lang: GlossaryLanguage): string {
    if (stage === 'trial') return pick(lang, '试跑版', 'Trial');
    if (stage === 'formal') return pick(lang, '正式版', 'Production');
    return pick(lang, '临时', 'Temporary');
}

/** Filter chip label for release stages in the Needs Review toolbar. */
export function stageFilterLabel(value: 'all' | 'formal' | 'trial', lang: GlossaryLanguage): string {
    if (value === 'all') return pick(lang, '全部阶段', 'All stages');
    return stageLabel(value, lang);
}

/** Top-level Needs Review filter / badge label. */
export function approvalKindLabel(kind: AcpApprovalKind | 'all', lang: GlossaryLanguage): string {
    const labels: Record<AcpApprovalKind | 'all', [string, string]> = {
        all: ['全部', 'All'],
        process_request: ['执行求助', 'Runtime Request'],
        review: ['产物审核', 'Review'],
        handoff: ['交接申请', 'Handoff'],
        proposal: ['建议与治理', 'Suggestions & Governance'],
    };
    return pick(lang, ...labels[kind]);
}

/** Distinguish plain rule suggestions from high-risk two-key governance approvals on cards. */
export function proposalGroupLabel(kind: ProposalKind | undefined, lang: GlossaryLanguage): string {
    return isGovernanceProposalKind(kind)
        ? pick(lang, '高危治理审批', 'Governance Approval')
        : pick(lang, '规则改进建议', 'Rule Suggestion');
}

/** Specific sub-kind badge for a proposal item. */
export function proposalKindLabel(kind: ProposalKind, lang: GlossaryLanguage): string {
    const labels: Record<ProposalKind, [string, string]> = {
        locked: ['红线', 'Locked'],
        check: ['脚本关口', 'Script Gate'],
        role: ['角色规则', 'Role'],
        qa: ['质检标尺', 'QA'],
        eval_change: ['考卷变更', 'Eval Change'],
        permission_escalation: ['越权申请', 'Escalation'],
        promote_formal: ['升正式版', 'Promote to Production'],
    };
    return pick(lang, ...labels[kind]);
}
