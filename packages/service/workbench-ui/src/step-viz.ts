/**
 * Pure, DOM-free view-model helpers for the workbench "key control node" visualisation.
 *
 * Everything here is plain data in / plain data out so the whole thing is unit-testable in a
 * read-only sandbox without rendering Preact or touching the network:
 *
 *   - {@link summarizeStepControlNodes} rolls a step list up into frozen / human-gate / auto-pass
 *     and the counted per-status totals declared on {@link StepControlNodeSummary}.
 *   - {@link parseWorkflowBlueprint} reads a first-class workflow (`.1agents/workflows/<workflowId>.json`)
 *     and normalises it into either a v2 step blueprint or the legacy v1 micro-DAG (or `none`).
 *   - {@link formatStepProgressBadge} renders the compact `第 k/N 步 · status` list badge and returns
 *     `null` for a single-step legacy job so its row is byte-for-byte unchanged.
 *   - {@link collectPreviewableArtifactPaths} collects the artifact paths the detail actually
 *     registered, so the frozen-artifact list can only ever show a preview button that really opens.
 */
import { stepStatusLabel, type GlossaryLanguage } from './glossary.js';
import type { AcpStepProgress, AcpStepRecord, AcpTaskDetail } from './types.js';

/** One-glance roll-up of a job's step list, mirrored by the `.acp-step-summary` bar. */
export interface StepControlNodeSummary {
    total: number;
    passed: number;
    humanGateCount: number;
    autoPassCount: number;
    awaitingApproval: number;
    blocked: number;
    running: number;
    locked: number;
    canceled: number;
}

/**
 * Count the key control nodes of a job. Returns exactly the fields declared on
 * {@link StepControlNodeSummary}: `total`, `passed`, `humanGateCount`, `autoPassCount`,
 * `awaitingApproval`, `blocked`, `running`, `locked`, `canceled` — there is no separate `checking`
 * counter. `humanGateCount` / `autoPassCount` read the explicit `gates.humanGate` boolean only, so a
 * historical step without `gates` contributes to neither (never throws). Status counts are exact for
 * the five counted states; `checking` (a transient sub-phase of `running`) and any unknown status
 * contribute to `total` only.
 */
export function summarizeStepControlNodes(steps: readonly AcpStepRecord[]): StepControlNodeSummary {
    const summary: StepControlNodeSummary = {
        total: steps.length,
        passed: 0,
        humanGateCount: 0,
        autoPassCount: 0,
        awaitingApproval: 0,
        blocked: 0,
        running: 0,
        locked: 0,
        canceled: 0,
    };
    for (const step of steps) {
        if (step.gates?.humanGate === true) summary.humanGateCount += 1;
        else if (step.gates?.humanGate === false) summary.autoPassCount += 1;
        switch (step.status) {
            case 'passed': summary.passed += 1; break;
            case 'awaiting_approval': summary.awaitingApproval += 1; break;
            case 'blocked': summary.blocked += 1; break;
            case 'running': summary.running += 1; break;
            case 'locked': summary.locked += 1; break;
            case 'canceled': summary.canceled += 1; break;
            // `checking` is a transient sub-phase of a running step; the summary shape has no slot for
            // it, so it contributes to `total` only (never miscounted as running).
            default: break;
        }
    }
    return summary;
}

/** Safe, display-only projection of one v2 step. Only whitelisted primitive fields are exposed. */
export interface WorkflowV2StepView {
    id: string;
    title: string;
    dependsOn: string[];
    injectArtifactsFrom: string[];
    hasScript: boolean;
    scriptChecks: string[];
    hasChecklist: boolean;
    checklistRefs: string[];
    hasRubric: boolean;
    rubricEnforcement?: 'observe' | 'block';
    humanGate: boolean;
}

export type WorkflowV2SessionRole = 'executor' | 'checker' | 'evaluator';

/** Safe, display-only projection of one declared companion-session slot (mirrors `sessionSlotSchema`). */
export interface WorkflowV2SessionView {
    role: WorkflowV2SessionRole;
    roleId?: string;
    routingProfile?: string;
    blind?: boolean;
    rubricPath?: string;
    provider?: string;
    model?: string;
}

/** Legacy v1 micro-DAG node, narrowed to the fields the existing renderer reads. */
export interface WorkflowV1NodeView {
    id: string;
    type?: string;
    dependsOn?: string[];
}

export interface WorkflowV1Policies {
    trial?: Record<string, unknown>;
    formal?: Record<string, unknown>;
}

export interface WorkflowV1Cycles {
    programBounce?: { from: string; to: string };
    qaRevise?: { from: string; to: string };
}

export type WorkflowBlueprint =
    | {
        kind: 'v2';
        totalSteps: number;
        humanGateCount: number;
        autoPassCount: number;
        steps: WorkflowV2StepView[];
        sessions: WorkflowV2SessionView[];
    }
    | { kind: 'v1'; nodes: WorkflowV1NodeView[]; policies?: WorkflowV1Policies; cycles?: WorkflowV1Cycles }
    | { kind: 'none' };

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const stringField = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;

const boolField = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

/** The session-slot keys the backend `sessionSlotSchema` actually declares and that are safe to display. */
const SESSION_SAFE_KEYS = ['roleId', 'routingProfile', 'provider', 'model', 'rubricPath'] as const;

function readSessionSlot(role: WorkflowV2SessionRole, slot: unknown): WorkflowV2SessionView | undefined {
    if (!isObject(slot)) return undefined;
    const view: WorkflowV2SessionView = { role };
    for (const key of SESSION_SAFE_KEYS) {
        const value = stringField(slot[key]);
        if (value !== undefined) view[key] = value;
    }
    const blind = boolField(slot.blind);
    if (blind !== undefined) view.blind = blind;
    return view;
}

function readV2Step(raw: unknown): WorkflowV2StepView {
    const step = isObject(raw) ? raw : {};
    const gates = isObject(step.gates) ? step.gates : undefined;
    const script = gates && isObject(gates.script) ? gates.script : undefined;
    const checklist = gates && isObject(gates.checklist) ? gates.checklist : undefined;
    const rubric = gates && isObject(gates.rubric) ? gates.rubric : undefined;
    const enforcement = rubric?.enforcement === 'block' ? 'block' : rubric ? 'observe' : undefined;
    return {
        id: stringField(step.id) ?? '',
        title: stringField(step.title) ?? '',
        dependsOn: stringList(step.dependsOn),
        injectArtifactsFrom: stringList(step.injectArtifactsFrom),
        hasScript: Boolean(script),
        scriptChecks: script ? stringList(script.checks) : [],
        hasChecklist: Boolean(checklist),
        checklistRefs: checklist ? stringList(checklist.checklistRefs) : [],
        hasRubric: Boolean(rubric),
        rubricEnforcement: enforcement,
        // Mirror the backend's authoritative default (`step.gates?.humanGate ?? true`, see
        // step-orchestration.ts and step-driver.ts): a step that omits `gates` or `gates.humanGate`
        // is a human gate, not an auto-pass. Only an explicit `gates.humanGate: false` auto-passes.
        humanGate: gates?.humanGate !== false,
    };
}

const SESSION_ROLES: WorkflowV2SessionRole[] = ['executor', 'checker', 'evaluator'];

/**
 * Normalise a first-class workflow (`.1agents/workflows/<workflowId>.json`) into the control-node view.
 *  - v2: object with `schemaVersion === 2` and a non-empty `steps[]`.
 *  - v1: object with a non-empty `nodes[]` (legacy micro-DAG, rendered exactly as before).
 *  - otherwise `none`.
 * Unknown/extra fields are never copied out, so no sensitive object can leak into the page.
 */
export function parseWorkflowBlueprint(workflow: unknown): WorkflowBlueprint {
    if (isObject(workflow) && workflow.schemaVersion === 2 && Array.isArray(workflow.steps) && workflow.steps.length > 0) {
        const steps = workflow.steps.map(readV2Step);
        const sessions: WorkflowV2SessionView[] = [];
        if (isObject(workflow.sessions)) {
            for (const role of SESSION_ROLES) {
                const slot = readSessionSlot(role, workflow.sessions[role]);
                if (slot) sessions.push(slot);
            }
        }
        return {
            kind: 'v2',
            totalSteps: steps.length,
            humanGateCount: steps.filter(step => step.humanGate).length,
            autoPassCount: steps.length - steps.filter(step => step.humanGate).length,
            steps,
            sessions,
        };
    }
    if (isObject(workflow) && Array.isArray(workflow.nodes) && workflow.nodes.length > 0) {
        const nodes: WorkflowV1NodeView[] = workflow.nodes.map(raw => {
            const node = isObject(raw) ? raw : {};
            return { id: stringField(node.id) ?? '', type: stringField(node.type), dependsOn: stringList(node.dependsOn) };
        });
        return {
            kind: 'v1',
            nodes,
            policies: isObject(workflow.policies) ? (workflow.policies as WorkflowV1Policies) : undefined,
            cycles: isObject(workflow.cycles) ? (workflow.cycles as WorkflowV1Cycles) : undefined,
        };
    }
    return { kind: 'none' };
}

/**
 * Compact list badge for a multi-step job, e.g. `第 2/3 步 · 待人工放行`
 * (`Step 2/3 · Awaiting approval`). When the status is missing or unrecognised the badge degrades to
 * just `第 k/N 步` / `Step k/N` without a trailing `· `. A single-step legacy job
 * (`!progress || progress.total <= 0`) returns `null` so its row stays unchanged.
 */
export function formatStepProgressBadge(
    progress: AcpStepProgress | undefined,
    language: GlossaryLanguage,
): string | null {
    if (!progress || !(progress.total > 0)) return null;
    const base = language === 'zh-CN'
        ? `第 ${progress.currentIndex}/${progress.total} 步`
        : `Step ${progress.currentIndex}/${progress.total}`;
    const status = stepStatusLabel(progress.currentStatus, language);
    return status ? `${base} · ${status}` : base;
}

/**
 * The set of artifact paths the task detail actually registered. `StepOrchestrationPanel` uses this to
 * decide whether a frozen artifact can open the existing preview drawer, so it never renders a dead
 * button for a path the preview cannot resolve.
 */
export function collectPreviewableArtifactPaths(detail: Pick<AcpTaskDetail, 'artifacts'>): Set<string> {
    const paths = new Set<string>();
    for (const group of detail.artifacts ?? []) {
        const list = Array.isArray(group?.artifacts) ? group.artifacts : [];
        for (const item of list) {
            if (!isObject(item)) continue;
            const path = item.path;
            if (typeof path === 'string' && path.trim().length > 0) paths.add(path);
        }
    }
    return paths;
}

/**
 * Whether one frozen artifact can actually be previewed. A legal 64-hex `digest` (the secure artifact route
 * resolves it), a safe absolute `http(s)` `url`, or — when `previewablePaths` is supplied — a path the task
 * detail registered so the third "open file" preview channel can serve it. Shared by the step panel and the
 * approvals centre so the "no previewable review artifact yet" warning is decided by the SAME rule the
 * preview buttons use.
 */
export function isPreviewableArtifact(
    artifact: { digest?: string; url?: string; path?: string } | undefined | null,
    previewablePaths?: ReadonlySet<string>,
): boolean {
    if (!artifact) return false;
    const validDigest = typeof artifact.digest === 'string' && /^[a-f0-9]{64}$/.test(artifact.digest);
    let safeUrl: string | undefined;
    if (typeof artifact.url === 'string' && artifact.url) {
        // Same rule as `model.safeArtifactUrl` (kept inline so this pure helper never drags the DOM-only
        // `model.ts` into the NodeNext service typecheck): absolute http(s), no embedded credentials.
        try {
            const parsed = new URL(artifact.url);
            safeUrl = ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : undefined;
        } catch { safeUrl = undefined; }
    }
    const filePreviewable = typeof artifact.path === 'string' && Boolean(previewablePaths?.has(artifact.path));
    return Boolean(validDigest || safeUrl || filePreviewable);
}

/** True when at least one frozen artifact is previewable (see {@link isPreviewableArtifact}). */
export function hasPreviewableArtifact(
    artifacts: readonly { digest?: string; url?: string; path?: string }[] | undefined,
    previewablePaths?: ReadonlySet<string>,
): boolean {
    return Array.isArray(artifacts) && artifacts.some(item => isPreviewableArtifact(item, previewablePaths));
}
