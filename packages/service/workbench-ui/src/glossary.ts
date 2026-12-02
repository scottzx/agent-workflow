/**
 * Single-point L1 user-facing terminology helpers for the workbench UI.
 *
 * Maps frozen L3 protocol identifiers (`channel`, `process_request`, `ticket`, `proposal`,
 * `handoff`, `convention`) to plain bilingual labels defined in `docs/glossary.md`, without
 * altering any wire protocol, RPC method name or URL hash route.
 */
import type { AcpApprovalItem, AcpApprovalKind, AcpBlockedReason, AcpCompanionRole, AcpGateStage, AcpStepStatus } from './types.js';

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
        step_gate: ['步骤门禁', 'Step Gate'],
        review: ['产物审核', 'Review'],
        handoff: ['交接申请', 'Handoff'],
        proposal: ['建议与治理', 'Suggestions & Governance'],
    };
    return pick(lang, ...labels[kind]);
}

/** Per-step status badge label (design doc §4.1 seven-state machine). */
export function stepStatusLabel(status: AcpStepStatus | string | undefined, lang: GlossaryLanguage): string {
    const labels: Record<string, [string, string]> = {
        locked: ['未解锁', 'Locked'],
        running: ['执行中', 'Running'],
        checking: ['门阀检查中', 'Checking gates'],
        awaiting_approval: ['待人工放行', 'Awaiting approval'],
        passed: ['已通过', 'Passed'],
        blocked: ['阻塞待处理', 'Blocked'],
        canceled: ['已中止', 'Canceled'],
    };
    const entry = status ? labels[status] : undefined;
    return entry ? pick(lang, ...entry) : String(status ?? '');
}

/** Gate sub-stage label for the three automated checkpoints. */
export function gateStageLabel(stage: AcpGateStage | string | undefined, lang: GlossaryLanguage): string {
    const labels: Record<string, [string, string]> = {
        script: ['脚本关口', 'Script Gate'],
        checklist: ['交叉复审', 'Cross-Review'],
        rubric: ['评分评价', 'Rubric Evaluation'],
    };
    const entry = stage ? labels[stage] : undefined;
    return entry ? pick(lang, ...entry) : String(stage ?? '');
}

/** Companion-session slot label: the worker seat and its two independent checkers. */
export function companionRoleLabel(role: AcpCompanionRole | string | undefined, lang: GlossaryLanguage): string {
    const labels: Record<string, [string, string]> = {
        executor: ['执行工位', 'Executor'],
        checker: ['交叉复审', 'Checker'],
        evaluator: ['评分评价', 'Evaluator'],
    };
    const entry = role ? labels[role] : undefined;
    return entry ? pick(lang, ...entry) : String(role ?? '');
}

/** Why a step is blocked (only meaningful while `status === 'blocked'`). */
export function blockedReasonLabel(reason: AcpBlockedReason | string | undefined, lang: GlossaryLanguage): string {
    const labels: Record<string, [string, string]> = {
        bounce_limit_exceeded: ['打回超限', 'Bounce limit exceeded'],
        session_lost: ['会话断连', 'Companion session lost'],
        gate_error: ['门禁异常', 'Gate error'],
    };
    const entry = reason ? labels[reason] : undefined;
    return entry ? pick(lang, ...entry) : String(reason ?? '');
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
