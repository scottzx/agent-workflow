/**
 * Pure workbench logic: hash routing, the approvals filter/empty state, the RSI fallback copy and the ticket
 * lights. None of it needs a DOM, so the same functions the page imports stay checkable in node.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    approvalsEmptyText,
    countGovernanceApprovals,
    countUrgentApprovals,
    filterApprovalQueue,
    sortApprovalQueue,
    type ApprovalQueueEntry,
} from '../workbench-ui/src/approvals-queue.js';
import { acpWorkflowHash, parseAcpWorkflowHash } from '../workbench-ui/src/model.js';
import { embedConfigFromSearch, hashForModule, isCollaborationModule, moduleFromHash, modules, telemetrySubtabFromHash } from '../workbench-ui/src/routing.js';
import { filterLogicalSessions, findLogicalSessionForPhysicalId, logicalKindCounts, orderedShellChain } from '../workbench-ui/src/logical-sessions-model.js';
import type { AcpLogicalSession } from '../workbench-ui/src/types.js';
import { filterWorkflows, summarizeWorkflowVersions, workflowErrorMessage } from '../workbench-ui/src/workflows-model.js';
import { roleRsiNotice } from '../workbench-ui/src/rsi-notice.js';
import { ticketLights } from '../workbench-ui/src/ticket-lights.js';
import {
    DSW_CANONICAL_TOKENS,
    DSW_HOST_EXTRA_TOKENS,
    extractDswTokenOverrides,
    inferHostColorScheme,
    installDswHostThemeSync,
    mergeDswTokenOverrides,
} from '../workbench-ui/src/dsw-theme-sync.js';
import { CANVAS_PAN_INTERACTIVE, CANVAS_PAN_THRESHOLD } from '../workbench-ui/src/canvas-pan.js';
import {
    answerPreviewFromAnswer,
    buildAnswerPayload,
    formatAnswerForDisplay,
    inferOtherOptionLabel,
    isQuestionAnswered,
    isOtherOptionText,
    legacyAnswerForDetail,
} from '../src/execution/process-answer-view.js';

interface QueueItem extends ApprovalQueueEntry {
    id: string;
}

const queue: QueueItem[] = [
    { id: 'proposal-1', kind: 'proposal', channel: 'formal', createdAt: '2026-11-26T04:00:00.000Z' },
    { id: 'proposal-2', kind: 'proposal', channel: 'trial', createdAt: '2026-11-26T05:00:00.000Z' },
    { id: 'review-1', kind: 'review', channel: 'formal', createdAt: '2026-11-26T03:00:00.000Z' },
];
const now = Date.parse('2026-11-26T06:00:00.000Z');

test('a module hash names its tab, including detail and drawer hashes', () => {
    assert.equal(moduleFromHash('#acp/approvals'), 'approvals');
    assert.equal(moduleFromHash('#acp/cases'), 'cases');
    assert.equal(moduleFromHash('#acp/tasks'), 'tasks');
    assert.equal(moduleFromHash('#acp/agents'), 'agents');
    // PR-D: the read-only Todo view is its own tab with its own hash.
    assert.equal(moduleFromHash('#acp/todos'), 'todos');
    // A task or case detail belongs to its module: opening one must not change the pressed tab.
    assert.equal(moduleFromHash('#acp/tasks/job-1?mode=drawer'), 'tasks');
    assert.equal(moduleFromHash('#acp/tasks/job-1?review=rev-1'), 'tasks');
    assert.equal(moduleFromHash('#acp/cases/case-1?origin=session-1'), 'cases');
    // Unknown, empty and look-alike hashes keep the current tab instead of guessing.
    assert.equal(moduleFromHash(''), undefined);
    assert.equal(moduleFromHash('#'), undefined);
    assert.equal(moduleFromHash('#acp/approvals-old'), undefined);
    assert.equal(moduleFromHash('#other/approvals'), undefined);
});

test('every module round-trips through the hash a tab click writes', () => {
    for (const module of modules) {
        const hash = hashForModule(module);
        assert.equal(hash, `#acp/${module}`);
        assert.equal(moduleFromHash(hash), module);
    }
});

test('the todos tab owns one hash, a round trip and no write surface', async () => {
    assert.ok(modules.includes('todos'));
    assert.equal(hashForModule('todos'), '#acp/todos');
    assert.equal(moduleFromHash('#acp/todos'), 'todos');
    // Look-alikes keep the current tab instead of guessing.
    assert.equal(moduleFromHash('#acp/todos-old'), undefined);
    assert.equal(moduleFromHash('#acp/todo'), undefined);
    assert.equal(moduleFromHash('#other/todos'), undefined);

    // The module's read-only contract: one SSE path, the four lifecycle filters, and label helpers that
    // never echo a raw enum value to the reader.
    const spec = new URL('../workbench-ui/src/TodosModule.tsx', import.meta.url).href;
    const todos = await import(spec) as {
        TODO_EVENT_STREAM_PATH: string;
        TODO_LIFECYCLE_FILTERS: readonly string[];
        todoLifecycleLabel(value: string): string;
        todoReadinessLabel(value: string): string;
    };
    assert.equal(todos.TODO_EVENT_STREAM_PATH, '/workbench/ui/api/events?includeSnapshot=0');
    assert.deepEqual([...todos.TODO_LIFECYCLE_FILTERS], ['all', 'active', 'parked_waiting', 'blocked_human', 'terminal']);
    for (const lifecycle of ['active', 'parked_waiting', 'blocked_human', 'terminal']) {
        const label = todos.todoLifecycleLabel(lifecycle);
        assert.ok(label.length > 0);
        assert.notEqual(label, lifecycle, `${lifecycle} must read as a label, not the raw enum`);
    }
    for (const readiness of ['waiting_dependency', 'dispatchable', 'awaiting_acceptance', 'human', 'done']) {
        const label = todos.todoReadinessLabel(readiness);
        assert.ok(label.length > 0);
        assert.notEqual(label, readiness);
    }
});

test('the approval queue filters by kind and channel before it decides what to show', () => {
    assert.deepEqual(filterApprovalQueue(queue, 'process_request', 'all', now), []);
    assert.deepEqual(
        filterApprovalQueue(queue, 'all', 'trial', now).map(item => item.id),
        ['proposal-2']
    );
    // Process requests lead, then the longest wait.
    const withRequest: QueueItem[] = [
        ...queue,
        { id: 'request-1', kind: 'process_request', channel: 'formal', createdAt: '2026-11-26T05:30:00.000Z' },
    ];
    assert.deepEqual(
        sortApprovalQueue(withRequest, now).map(item => item.id),
        ['request-1', 'review-1', 'proposal-1', 'proposal-2']
    );
});

test('an empty filtered queue keeps the filter bar and says so instead of going blank', () => {
    const filtered = filterApprovalQueue(queue, 'process_request', 'all', now);
    assert.equal(filtered.length, 0);
    const filteredText = approvalsEmptyText(queue.length, 'zh-CN');
    assert.match(filteredText, /当前筛选/);
    assert.match(filteredText, /没有待审批的事项/);
    // A genuinely empty inbox uses the plain wording; the English page gets its own strings.
    assert.match(approvalsEmptyText(0, 'zh-CN'), /^没有待审批的事项。$/);
    assert.match(approvalsEmptyText(3, 'en'), /No approvals match this filter/);
    assert.match(approvalsEmptyText(0, 'en'), /Nothing is waiting for a decision/);
});

test('a role the project never registered reads as an empty state, never as the backend error', () => {
    const missing = roleRsiNotice(404, 'not_found', 'ppt-maker');
    assert.equal(missing.kind, 'missing-role');
    assert.match(missing.title, /还没有 RSI 标准/);
    assert.match(missing.description, /ppt-maker/);
    assert.match(missing.description, /\.1agents\/roles\//);
    assert.doesNotMatch(`${missing.title}${missing.description}`, /Role not found|not_found|404/);

    // A role id the route cannot use as one path segment is called out separately.
    const invalid = roleRsiNotice(400, 'invalid_role', 'a:b');
    assert.equal(invalid.kind, 'invalid-role');
    assert.match(invalid.description, /a:b/);

    // Everything else is a temporary read failure with a retry, not a red raw message.
    const unavailable = roleRsiNotice(503, undefined, 'ppt-maker');
    assert.equal(unavailable.kind, 'unavailable');
    assert.doesNotMatch(`${unavailable.title}${unavailable.description}`, /503|Role not found/);

    assert.match(roleRsiNotice(404, undefined, 'ppt-maker', 'en').title, /no RSI standard/i);
    assert.match(roleRsiNotice(undefined, undefined, 'ppt-maker', 'en').title, /unavailable/i);
});

test('ticket lights show a placeholder for counts the ledger never recorded', () => {
    const unrecorded = ticketLights({ round: 2, selfCheckDone: 0, selfCheckTotal: 0, openMust: 0, openProposals: 0, mismatches: 0 });
    assert.equal(unrecorded.round, 'R2');
    assert.equal(unrecorded.self, '自检 —');
    assert.equal(unrecorded.selfState, 'unknown');
    assert.equal(unrecorded.program, '机检 0');
    assert.equal(unrecorded.programState, 'ok');
    assert.equal(unrecorded.qa, 'QA 0');
    assert.equal(unrecorded.qaState, 'ok');

    const absent = ticketLights({});
    assert.equal(absent.round, 'R—');
    assert.equal(absent.selfState, 'unknown');
    assert.equal(absent.program, '机检 —');
    assert.equal(absent.qa, 'QA —');

    const running = ticketLights({ round: 3, selfCheckDone: 2, selfCheckTotal: 4, openMust: 1, mismatches: 2 });
    assert.equal(running.self, '2/4');
    assert.equal(running.selfState, 'wait');
    assert.equal(running.programState, 'bad');
    assert.equal(running.qaState, 'warn');
    assert.equal(ticketLights({ round: 1, selfCheckDone: 2, selfCheckTotal: 2 }).selfState, 'ok');
});

// ---------------------------------------------------------------------------------------------
// The workflow module: hash routing, filtering, lifecycle projection and friendly failures.
// ---------------------------------------------------------------------------------------------

type WorkflowRecord = import('../workbench-ui/src/types.js').AcpWorkflowRecord;

const digestOf = (seed: string) => seed.repeat(64).slice(0, 64);

function workflowRecord(overrides: Partial<WorkflowRecord> & { workflowId: string }): WorkflowRecord {
    const digest = overrides.digest ?? digestOf('a');
    return {
        name: `Workflow ${overrides.workflowId}`,
        description: '',
        version: '1.0.0',
        digest,
        relativePath: `.1agents/workflows/${overrides.workflowId}.json`,
        gitVersion: { dirty: false },
        summary: { totalSteps: 3, humanGateCount: 1, autoPassCount: 2, sessions: [] },
        lifecycle: { currentLifecycle: 'trial', versions: [], formalDigest: null },
        workflow: { schemaVersion: 2, steps: [{ id: 's', title: 'S' }] },
        jobCount: 0,
        ...overrides,
    };
}

test('workflows is a top-level module with its own hash, including a deep link to one workflow', () => {
    assert.ok(modules.includes('workflows'));
    // PR-T3 adds `telemetry` as a sibling top-level module; PR-D adds `todos` right after the approval
    // queue, because both answer "what is waiting for me now". The array IS the tab order.
    assert.deepEqual([...modules], ['approvals', 'todos', 'pm', 'cases', 'tasks', 'workflows', 'agents', 'telemetry']);
    assert.equal(moduleFromHash('#acp/workflows'), 'workflows');
    assert.equal(moduleFromHash('#acp/workflows/pr-delivery'), 'workflows');
    // The workflow tab is a sibling of the others, not a detail of the task list.
    assert.equal(moduleFromHash('#acp/workflow'), undefined);
    assert.equal(moduleFromHash('#acp/workflows-old'), undefined);
    assert.equal(moduleFromHash('#other/workflows'), undefined);
});

test('a workflow hash round-trips and refuses traversal, separators and control characters', () => {
    assert.deepEqual(parseAcpWorkflowHash('#acp/workflows'), { workflowId: undefined });
    assert.deepEqual(parseAcpWorkflowHash('#acp/workflows/pr-delivery'), { workflowId: 'pr-delivery' });
    assert.equal(acpWorkflowHash({}), '#acp/workflows');
    assert.equal(acpWorkflowHash({ workflowId: 'pr-delivery' }), '#acp/workflows/pr-delivery');
    for (const route of [{}, { workflowId: 'pr-delivery' }, { workflowId: 'ppt-beautifier.v2' }]) {
        const hash = acpWorkflowHash(route);
        const parsed = parseAcpWorkflowHash(hash);
        assert.ok(parsed, `expected ${hash} to parse`);
        assert.equal(parsed!.workflowId, route.workflowId);
    }

    // Traversal, encoded separators, control characters, query strings and an over-long id all fail closed.
    for (const hash of [
        '#acp/workflows/../etc',
        '#acp/workflows/a%2Fb',
        '#acp/workflows/a%5Cb',
        '#acp/workflows/a%00b',
        '#acp/workflows/a%0Ab',
        '#acp/workflows/x?y=1',
        '#acp/workflows/',
        // A bare dot segment would make a path join resolve to the directory or its parent.
        '#acp/workflows/.',
        '#acp/workflows/..',
        '#acp/workflows/%2e%2e',
        `#acp/workflows/${'a'.repeat(129)}`,
        '#acp/tasks/job-1',
        '',
    ]) {
        assert.equal(parseAcpWorkflowHash(hash), null, `expected ${hash} to be rejected`);
    }
});

test('the workflow list filters by stage and keyword without reordering the gateway answer', () => {
    const trialWhitespace = workflowRecord({ workflowId: 'b-workflow', name: 'Whitespace Drafting', description: 'outline generation' });
    const formal = workflowRecord({
        workflowId: 'a-workflow',
        name: 'Delivery',
        description: 'isolated implementation',
        lifecycle: { currentLifecycle: 'formal', versions: [], formalDigest: digestOf('a') },
    });
    const rows = [formal, trialWhitespace];

    // Order is the gateway's (already sorted by workflowId); filtering never reshuffles it.
    assert.deepEqual(filterWorkflows(rows, { stage: 'all', query: '' }).map(row => row.workflowId), ['a-workflow', 'b-workflow']);
    assert.deepEqual(filterWorkflows(rows, { stage: 'formal', query: '' }).map(row => row.workflowId), ['a-workflow']);
    assert.deepEqual(filterWorkflows(rows, { stage: 'trial', query: '' }).map(row => row.workflowId), ['b-workflow']);
    assert.deepEqual(filterWorkflows(rows, { stage: 'all', query: 'OUTLINE' }).map(row => row.workflowId), ['b-workflow']);
    assert.deepEqual(filterWorkflows(rows, { stage: 'all', query: ' a-workflow ' }).map(row => row.workflowId), ['a-workflow']);
    assert.deepEqual(filterWorkflows(rows, { stage: 'all', query: 'nothing-matches' }), []);
    // The keyword also reads the description, and a whitespace-only query is "no filter".
    assert.deepEqual(filterWorkflows(rows, { stage: 'all', query: 'isolated' }).map(row => row.workflowId), ['a-workflow']);
    assert.deepEqual(filterWorkflows(rows, { stage: 'all', query: '   ' }).length, 2);
});

test('the version summary names the formal pointer, divergence and real rollback candidates', () => {
    const disk = digestOf('b');
    const olderFormal = digestOf('c');
    const newestFormal = digestOf('d');
    const formalOnlyOnDisk = workflowRecord({
        workflowId: 'formal',
        digest: disk,
        lifecycle: {
            currentLifecycle: 'formal',
            formalDigest: disk,
            versions: [{ versionId: 'formal-b', digest: disk, lifecycle: 'formal', createdAt: '2026-12-03T10:00:00.000Z', createdBy: { kind: 'person' }, content: '{}' }],
        },
    });
    const diskFormal = summarizeWorkflowVersions(formalOnlyOnDisk);
    assert.equal(diskFormal.isDiskFormal, true);
    assert.equal(diskFormal.hasDivergedFormal, false);
    assert.deepEqual(diskFormal.rollbackCandidates, []);

    // Disk bytes were edited after the last promote: trial by projection, but a formal snapshot exists.
    const diverged = workflowRecord({
        workflowId: 'diverged',
        digest: disk,
        lifecycle: {
            currentLifecycle: 'trial',
            formalDigest: newestFormal,
            versions: [
                { versionId: 'formal-older', digest: olderFormal, lifecycle: 'formal', createdAt: '2026-12-01T10:00:00.000Z', createdBy: { kind: 'person' }, content: '{}' },
                { versionId: 'trial-b', digest: disk, lifecycle: 'trial', createdAt: '2026-12-03T10:00:00.000Z', createdBy: { kind: 'coach' }, content: '{}' },
                { versionId: 'formal-newest', digest: newestFormal, lifecycle: 'formal', createdAt: '2026-12-02T10:00:00.000Z', createdBy: { kind: 'person' }, content: '{}' },
                // A digest promoted twice is still one version.
                { versionId: 'formal-newest-again', digest: newestFormal, lifecycle: 'formal', createdAt: '2026-12-02T11:00:00.000Z', createdBy: { kind: 'person' }, content: '{}' },
            ],
        },
    });
    const summary = summarizeWorkflowVersions(diverged);
    assert.equal(summary.isDiskFormal, false);
    assert.equal(summary.hasDivergedFormal, true);
    // Only formal snapshots the pointer does not currently name, deduplicated and newest first.
    assert.deepEqual(summary.rollbackCandidates.map(item => item.digest), [olderFormal]);

    const none = summarizeWorkflowVersions(workflowRecord({ workflowId: 'fresh' }));
    assert.deepEqual(none, { isDiskFormal: false, hasDivergedFormal: false, rollbackCandidates: [] });
});

test('workflow failures explain the three real cases instead of echoing a raw status code', () => {
    const page = workflowErrorMessage({ status: 403, code: 'page_action_required' }, 'zh-CN');
    assert.match(page, /人在工作台页面/);
    assert.doesNotMatch(page, /403/);

    const missing = workflowErrorMessage({ status: 404, code: 'not_found', message: 'Workflow "ghost" not found' }, 'en');
    assert.match(missing, /not found/);
    assert.doesNotMatch(missing, /404/);

    const corrupt = workflowErrorMessage({ status: 409, message: 'snapshot content does not match its digest in /tmp/state/workflow-versions.json' }, 'zh-CN');
    assert.match(corrupt, /workflow-versions\.json/);
    assert.match(corrupt, /损坏/);
    assert.doesNotMatch(corrupt, /409/);

    // A generic failure keeps the detail but never lets a leading HTTP status become the answer.
    const generic = workflowErrorMessage(new Error('409 Workflow version store is unreadable'), 'en');
    assert.match(generic, /Workflow version store is unreadable/);
    assert.doesNotMatch(generic, /409/);
    assert.match(workflowErrorMessage(undefined, 'en'), /failed/);
});


/** The structural shape of the phone master/detail reducer, typed here so the test needs no JSX config. */
interface SessionFrameT { sessionId: string; title?: string; workspaceLabel?: string }
type SessionViewActionT =
    | { kind: 'list' }
    | { kind: 'root'; frame: SessionFrameT }
    | { kind: 'drill'; frame: SessionFrameT }
    | { kind: 'pop'; index: number };
interface SessionViewStateT { frames: SessionFrameT[]; listOpen: boolean }
interface SessionViewModuleT {
    initialSessionView: SessionViewStateT;
    reduceSessionView(state: SessionViewStateT, action: SessionViewActionT): SessionViewStateT;
    sessionViewResetsScroll(state: SessionViewStateT, action: SessionViewActionT): boolean;
    scrollPageToTop(): void;
}

// ---------------------------------------------------------------------------------------------
// PR-T18: the phone master/detail switch. The reducer is the only place the "which half is on
// screen" decision lives, so it is tested as a state machine rather than through a DOM.
// ---------------------------------------------------------------------------------------------

test('session view reducer: back to the list, drill down, breadcrumb pop and re-select each land exactly once', async () => {
    const spec = new URL('../workbench-ui/src/TelemetryModule.tsx', import.meta.url).href;
    const { reduceSessionView, initialSessionView } = await import(spec) as SessionViewModuleT;

    // Opening the module: nothing selected, list visible.
    assert.deepEqual(initialSessionView, { frames: [], listOpen: false });

    const listed = reduceSessionView(initialSessionView, { kind: 'list' });
    assert.equal(listed.listOpen, true);

    const rooted = reduceSessionView(listed, { kind: 'root', frame: { sessionId: 'session-a', title: '总管 A' } });
    assert.deepEqual(rooted, { frames: [{ sessionId: 'session-a', title: '总管 A' }], listOpen: false });

    const drilled = reduceSessionView(rooted, { kind: 'drill', frame: { sessionId: 'session-b', title: '子会话 B' } });
    assert.deepEqual(drilled.frames.map(frame => frame.sessionId), ['session-a', 'session-b']);
    assert.equal(drilled.listOpen, false, 'drilling closes the list');

    // A breadcrumb pop trims the stack and stays on the tree.
    const popped = reduceSessionView(drilled, { kind: 'pop', index: 0 });
    assert.deepEqual(popped.frames.map(frame => frame.sessionId), ['session-a']);

    // Re-selecting a root from the list REPLACES the stack: a stale drill-down can never survive it.
    const reselected = reduceSessionView(drilled, { kind: 'root', frame: { sessionId: 'session-c' } });
    assert.deepEqual(reselected.frames.map(frame => frame.sessionId), ['session-c']);

    // Going back keeps the frames, so re-opening the same session does not reload its timeline.
    const back = reduceSessionView(drilled, { kind: 'list' });
    assert.deepEqual(back.frames.map(frame => frame.sessionId), ['session-a', 'session-b']);
});

test('CR R1 M1/S1: only a real screen change resets scroll — a real pop does, every no-op does not', async () => {
    const spec = new URL('../workbench-ui/src/TelemetryModule.tsx', import.meta.url).href;
    const { reduceSessionView, sessionViewResetsScroll } = await import(spec) as SessionViewModuleT;

    const view = { frames: [{ sessionId: 'a' }, { sessionId: 'b' }], listOpen: false };

    // A breadcrumb pop onto an ancestor really swaps the tree, so it must start at the top again.
    // (The pre-CR `action.kind !== 'pop'` predicate returned false here and left the reader mid-tree.)
    assert.notEqual(reduceSessionView(view, { kind: 'pop', index: 0 }), view);
    assert.equal(sessionViewResetsScroll(view, { kind: 'pop', index: 0 }), true, 'a real pop resets scroll');

    // No-ops: the reducer returns the same object, and no scroll reset may fire.
    const noops: Array<[SessionViewStateT, SessionViewActionT, string]> = [
        [view, { kind: 'pop', index: 1 }, 'popping the current frame'],
        [view, { kind: 'pop', index: 9 }, 'an out-of-range pop'],
        [view, { kind: 'pop', index: -1 }, 'a negative pop index'],
        [view, { kind: 'drill', frame: { sessionId: 'b' } }, 're-drilling the current session'],
        [{ ...view, listOpen: true }, { kind: 'list' }, 'listing while already listing'],
        [{ frames: [{ sessionId: 'a' }], listOpen: false }, { kind: 'root', frame: { sessionId: 'a' } }, 're-picking the root already shown'],
    ];
    for (const [state, action, label] of noops) {
        assert.equal(reduceSessionView(state, action), state, `${label} returns the same object`);
        assert.equal(sessionViewResetsScroll(state, action), false, `${label} must not reset scroll`);
    }

    // Re-rooting on an ancestor truncates the stack — a different tree, so it is a real change.
    assert.notEqual(reduceSessionView(view, { kind: 'root', frame: { sessionId: 'a' } }), view);
    assert.equal(sessionViewResetsScroll(view, { kind: 'root', frame: { sessionId: 'a' } }), true, 're-rooting resets scroll');

    // Real changes reset, whatever their kind.
    assert.equal(sessionViewResetsScroll({ frames: [], listOpen: false }, { kind: 'list' }), true);
    assert.equal(sessionViewResetsScroll({ frames: [], listOpen: true }, { kind: 'root', frame: { sessionId: 'x' } }), true);
    assert.equal(sessionViewResetsScroll({ frames: [{ sessionId: 'a' }], listOpen: false }, { kind: 'drill', frame: { sessionId: 'x' } }), true);
    assert.equal(sessionViewResetsScroll(view, { kind: 'root', frame: { sessionId: 'z' } }), true);
});

test('CR R1 S5: drilling while the list is open closes the list AND pushes the child frame', async () => {
    const spec = new URL('../workbench-ui/src/TelemetryModule.tsx', import.meta.url).href;
    const { reduceSessionView, sessionViewResetsScroll } = await import(spec) as SessionViewModuleT;

    // The list is open on a phone with an existing trunk; a drill from a branch capsule must both
    // close the list and push the child — the one branch the old same-session guard could swallow.
    const listed: SessionViewStateT = { frames: [{ sessionId: 'a', title: '总管 A' }], listOpen: true };
    const drilled = reduceSessionView(listed, { kind: 'drill', frame: { sessionId: 'b', title: '子会话 B' } });
    assert.equal(drilled.listOpen, false, 'drilling closes the list');
    assert.deepEqual(drilled.frames.map(frame => frame.sessionId), ['a', 'b'], 'and pushes the child frame');
    assert.equal(sessionViewResetsScroll(listed, { kind: 'drill', frame: { sessionId: 'b' } }), true, 'that is a real screen change');

    // Even re-drilling the session that is already the trunk is a real change when the list covers it:
    // the reader moves from list to tree, so the list must close and the scroll must reset — but the
    // crumb must NOT be duplicated, or the breadcrumb would show the same session twice.
    const reDrillTrunk = reduceSessionView(listed, { kind: 'drill', frame: { sessionId: 'a' } });
    assert.equal(reDrillTrunk.listOpen, false, 'the list closes');
    assert.deepEqual(reDrillTrunk.frames.map(frame => frame.sessionId), ['a'], 'no duplicate crumb is pushed');
    assert.equal(sessionViewResetsScroll(listed, { kind: 'drill', frame: { sessionId: 'a' } }), true);
});

test('embedConfigFromSearch parses trajectory embed mode and sanitizes sessionId', () => {
    assert.deepEqual(embedConfigFromSearch(''), {});
    assert.deepEqual(embedConfigFromSearch('?embed=trajectory&sessionId=session-123'), {
        embed: 'trajectory',
        sessionId: 'session-123',
    });
    assert.deepEqual(embedConfigFromSearch('?embed=unknown&sessionId=session-123'), {
        sessionId: 'session-123',
    });
    // Rejects control characters in sessionId.
    assert.deepEqual(embedConfigFromSearch('?embed=trajectory&sessionId=bad%0Aid'), {
        embed: 'trajectory',
    });
});

function fakeDswElement(attributes: Record<string, string> = {}): any {
    const properties = new Map<string, string>();
    const attrs = new Map<string, string>(Object.entries(attributes));
    return {
        properties,
        style: {
            getPropertyValue: (name: string) => properties.get(name) ?? '',
            setProperty: (name: string, value: string) => {
                properties.set(name, value);
            },
            removeProperty: (name: string) => {
                properties.delete(name);
                return '';
            },
        },
        getAttribute: (name: string) => (attrs.has(name) ? attrs.get(name)! : null),
        setAttribute: (name: string, value: string) => {
            attrs.set(name, value);
        },
        removeAttribute: (name: string) => {
            attrs.delete(name);
        },
        classList: { contains: (name: string) => (attrs.get('class') ?? '').split(/\s+/).includes(name) },
    };
}

function dswComputedStyle(values: Record<string, string>, colorScheme?: string): any {
    return { getPropertyValue: (name: string) => values[name] ?? '', colorScheme };
}

test('dsw-theme-sync extracts live --dsw-* custom properties and infers host light/dark theme', () => {
    const map: Record<string, string> = {
        '--dsw-alias-bg-base': ' #151517 ',
        '--dsw-alias-border-l2': 'rgba(255,255,255,0.1)',
        '--dsw-custom-accent': '#4f46e5',
        '--ds-font-family-code': "'SF Mono', monospace",
        '--dsh-content-font-size': '15px',
        '--dsh-content-font-size-secondary': '13px',
        '--unrelated-var': 'red',
        '--dsh-unknown': 'ignored',
    };
    const style = {
        0: '--dsw-custom-accent',
        1: '--unrelated-var',
        2: '--dsh-content-font-size',
        length: 3,
        getPropertyValue: (name: string) => map[name] ?? '',
    };
    const tokens = extractDswTokenOverrides(style);
    assert.equal(tokens['--dsw-alias-bg-base'], '#151517');
    assert.equal(tokens['--dsw-alias-border-l2'], 'rgba(255,255,255,0.1)');
    assert.equal(tokens['--dsw-custom-accent'], '#4f46e5');
    assert.equal('--unrelated-var' in tokens, false);
    // DSH 0.3's :root reading-size/font tokens are not --dsw-* prefixed but must travel too.
    assert.equal(tokens['--ds-font-family-code'], "'SF Mono', monospace");
    assert.equal(tokens['--dsh-content-font-size'], '15px');
    assert.equal(tokens['--dsh-content-font-size-secondary'], '13px');
    assert.equal('--dsh-unknown' in tokens, false);

    assert.equal(inferHostColorScheme({ getAttribute: name => (name === 'data-theme' ? 'dark' : null) }), 'dark');
    assert.equal(inferHostColorScheme({ classList: { contains: cls => cls === 'light' } }), 'light');
    assert.equal(inferHostColorScheme({}, 'dark'), 'dark');
    assert.equal(inferHostColorScheme({}, 'normal'), undefined);
    // DSH 0.3: body[data-ds-dark-theme] is a boolean attribute — even the empty string means dark.
    assert.equal(inferHostColorScheme({ getAttribute: name => (name === 'data-ds-dark-theme' ? '' : null) }), 'dark');
    assert.equal(inferHostColorScheme({ getAttribute: name => (name === 'data-ds-dark-theme' ? 'dark' : null) }), 'dark');
    assert.equal(inferHostColorScheme({ hasAttribute: name => name === 'data-ds-dark-theme' }), 'dark');
    assert.equal(inferHostColorScheme({ getAttribute: name => (name === 'data-color-scheme' ? 'dark' : null) }), 'dark');
    assert.equal(inferHostColorScheme({ classList: { contains: cls => cls === 'dark' } }), 'dark');
    // The official body boolean wins over a contradicting legacy data-theme attribute.
    assert.equal(
        inferHostColorScheme({ getAttribute: name => (name === 'data-ds-dark-theme' ? '' : name === 'data-theme' ? 'light' : null) }),
        'dark',
    );
});

test('DSW_CANONICAL_TOKENS covers the DSH 0.3 radius, elevation, font, link, scrollbar, settings and focus tokens', () => {
    const canonical: readonly string[] = DSW_CANONICAL_TOKENS;
    for (const token of [
        '--dsw-radius-xs',
        '--dsw-radius-sm',
        '--dsw-radius-md',
        '--dsw-radius-lg',
        '--dsw-radius-xl',
        '--dsw-radius-panel',
        '--dsw-elevation-panel',
        '--dsw-elevation-prominent',
        '--dsw-elevation-soft',
        '--dsw-font-family',
        '--ds-font-family-code',
        '--dsw-alias-bg-module-platform',
        '--dsw-alias-settings-card-fill',
        '--dsw-alias-settings-card-stroke',
        '--dsw-alias-link',
        '--dsw-alias-scrollbar-bg-l1',
        '--dsw-alias-scrollbar-bg-l2',
        '--dsw-focus-ring-width',
        '--dsw-focus-ring-color',
        '--dsh-content-font-size',
        '--dsh-content-font-size-secondary',
    ]) {
        assert.ok(canonical.includes(token), `${token} missing from DSW_CANONICAL_TOKENS`);
    }
    assert.deepEqual([...DSW_HOST_EXTRA_TOKENS], [
        '--ds-font-family-code',
        '--dsh-content-font-size',
        '--dsh-content-font-size-secondary',
    ]);
});

test('dsw-theme-sync merges the documentElement and body snapshots with body precedence', () => {
    const rootStyle = dswComputedStyle({
        '--dsw-alias-bg-base': '#ffffff',
        '--dsw-alias-label-primary': '#111111',
        '--dsw-radius-panel': '28px',
    });
    const bodyStyle = dswComputedStyle({
        '--dsw-alias-bg-base': '#151517',
        '--dsw-alias-label-primary': '#eeeeee',
        '--dsh-content-font-size': '16px',
    });
    const merged = mergeDswTokenOverrides(rootStyle, bodyStyle);
    assert.equal(merged['--dsw-alias-bg-base'], '#151517');
    assert.equal(merged['--dsw-alias-label-primary'], '#eeeeee');
    assert.equal(merged['--dsw-radius-panel'], '28px');
    assert.equal(merged['--dsh-content-font-size'], '16px');
    assert.equal(mergeDswTokenOverrides(rootStyle)['--dsw-alias-bg-base'], '#ffffff');
});

test('dsw-theme-sync mirrors both DSH 0.3 roots and writes data-theme + body[data-ds-dark-theme] to the iframe', () => {
    const parentRoot = fakeDswElement();
    const parentBody = fakeDswElement({ 'data-ds-dark-theme': '' });
    const localRoot = fakeDswElement();
    const localBody = fakeDswElement();
    let rootValues: Record<string, string> = {
        '--dsw-radius-panel': '28px',
        '--dsw-alias-bg-base': '#ffffff',
        '--dsw-alias-label-primary': '#111111',
        '--ds-font-family-code': "'SF Mono', monospace",
    };
    let bodyValues: Record<string, string> = {
        '--dsw-alias-bg-base': '#151517',
        '--dsw-alias-label-primary': '#eeeeee',
        '--dsw-alias-link': '#7aaaff',
        '--dsh-content-font-size': '15px',
        '--dsh-content-font-size-secondary': '14px',
    };
    let hostColorScheme: string | undefined;
    const parentWin: any = {
        getComputedStyle: (el: any) => dswComputedStyle(el === parentRoot ? rootValues : bodyValues, hostColorScheme),
    };
    const parentDoc: any = { documentElement: parentRoot, body: parentBody, defaultView: parentWin };
    parentWin.document = parentDoc;
    const iframeWin: any = { parent: parentWin };
    let notify: (() => void) | undefined;
    class FakeMutationObserver {
        constructor(callback: () => void) {
            notify = callback;
        }
        observe(): void {}
        disconnect(): void {}
    }
    const env: any = {
        window: iframeWin,
        document: { documentElement: localRoot, body: localBody },
        MutationObserver: FakeMutationObserver,
    };

    const dispose = installDswHostThemeSync(env);
    // body overrides the same token from :root; root-only tokens stay visible.
    assert.equal(localRoot.properties.get('--dsw-alias-bg-base'), '#151517');
    assert.equal(localRoot.properties.get('--dsw-radius-panel'), '28px');
    assert.equal(localRoot.properties.get('--dsh-content-font-size'), '15px');
    assert.equal(localRoot.properties.get('--dsh-content-font-size-secondary'), '14px');
    assert.equal(localRoot.properties.get('--ds-font-family-code'), "'SF Mono', monospace");
    assert.equal(localBody.properties.get('--dsw-alias-bg-base'), '#151517');
    assert.equal(localBody.properties.get('--dsw-alias-link'), '#7aaaff');
    assert.equal(localRoot.getAttribute('data-theme'), 'dark');
    assert.equal(localBody.getAttribute('data-ds-dark-theme'), '');

    // Host goes light: the boolean body attribute is removed and both iframe roots follow.
    parentBody.removeAttribute('data-ds-dark-theme');
    hostColorScheme = 'light';
    bodyValues = { ...bodyValues, '--dsw-alias-bg-base': '#ffffff' };
    delete bodyValues['--dsw-alias-link'];
    notify?.();
    assert.equal(localRoot.getAttribute('data-theme'), 'light');
    assert.equal(localBody.getAttribute('data-ds-dark-theme'), null);
    assert.equal(localRoot.properties.get('--dsw-alias-bg-base'), '#ffffff');
    assert.equal(localRoot.properties.has('--dsw-alias-link'), false);
    assert.equal(localBody.properties.has('--dsw-alias-link'), false);
    dispose();
});

test('dsw-theme-sync MutationObserver watches both DSH 0.3 roots and cleanup disconnects', () => {
    const parentRoot = fakeDswElement({ 'data-theme': 'dark' });
    const parentBody = fakeDswElement();
    const localRoot = fakeDswElement();
    const localBody = fakeDswElement();
    const parentWin: any = { getComputedStyle: () => dswComputedStyle({}) };
    const parentDoc: any = { documentElement: parentRoot, body: parentBody, defaultView: parentWin };
    parentWin.document = parentDoc;
    const observed: Array<{ target: unknown; options: any }> = [];
    let disconnectCount = 0;
    class FakeMutationObserver {
        observe(target: unknown, options: any): void {
            observed.push({ target, options });
        }
        disconnect(): void {
            disconnectCount += 1;
        }
    }
    const env: any = {
        window: { parent: parentWin },
        document: { documentElement: localRoot, body: localBody },
        MutationObserver: FakeMutationObserver,
    };
    const dispose = installDswHostThemeSync(env);

    assert.equal(observed.length, 2);
    assert.equal(observed[0].target, parentRoot);
    assert.equal(observed[1].target, parentBody);
    for (const { options } of observed) {
        assert.equal(options.attributes, true);
        assert.deepEqual(
            [...options.attributeFilter].sort(),
            ['class', 'data-color-scheme', 'data-ds-dark-theme', 'data-theme', 'style'],
        );
    }
    dispose();
    assert.equal(disconnectCount, 1);
    dispose();
    assert.equal(disconnectCount, 1);
});

test('canvas panning only hijacks a mouse drag on empty canvas, never a click on a control', () => {
    // A press has to travel before it counts as a pan; a tap that moves 1px stays a click.
    assert.ok(CANVAS_PAN_THRESHOLD >= 2 && CANVAS_PAN_THRESHOLD <= 8, `threshold ${CANVAS_PAN_THRESHOLD}px is a click, not a drag`);
    // Every control that lives inside a canvas keeps its own pointer behaviour.
    for (const selector of ['a', 'button', 'input', 'select', 'textarea', '[role="button"]']) {
        assert.ok(CANVAS_PAN_INTERACTIVE.includes(selector), `${selector} must opt out of canvas panning`);
    }
});

test('logical-sessions-model counts, filters, resolves physical shells, and orders shell chain', () => {
    const sample: AcpLogicalSession[] = [
        {
            logicalSessionId: 'sa-pm-1',
            kind: 'resident',
            capabilities: { pm: true, resident: true, roleKind: 'pm', roleId: 'pm-1', homeCwd: '/repo/a' },
            status: 'active',
            currentShell: { sessionId: 'sess-pm-new', host: 'dsh-superagent', boundAt: '2027-01-02T01:00:00.000Z' },
            shells: [
                { sessionId: 'sess-pm-old', host: 'dsh-superagent', boundAt: '2027-01-01T00:00:00.000Z', retiredAt: '2027-01-02T01:00:00.000Z', archived: true, rotatedOutTo: 'sess-pm-new', reason: 'quota' },
                { sessionId: 'sess-pm-new', host: 'dsh-superagent', boundAt: '2027-01-02T01:00:00.000Z' },
            ],
        },
        {
            logicalSessionId: 'a2a:job-42',
            kind: 'a2a',
            a2a: { jobId: 'job-42', originSessionId: 'sess-pm-new', targetId: 'host:local', role: 'executor', agentPreset: 'standard' },
            status: 'active',
            currentShell: { sessionId: 'worker-s2', host: 'local', boundAt: '2027-01-02T02:00:00.000Z' },
            shells: [
                { sessionId: 'worker-s1', host: 'local', boundAt: '2027-01-02T01:30:00.000Z', retiredAt: '2027-01-02T02:00:00.000Z', archived: true, rotatedOutTo: 'worker-s2', reason: 'a2a_continue' },
                { sessionId: 'worker-s2', host: 'local', boundAt: '2027-01-02T02:00:00.000Z' },
            ],
        },
        {
            logicalSessionId: 'session-user-1',
            kind: 'user',
            status: 'active',
            currentShell: { sessionId: 'session-user-1', host: 'unbound', boundAt: '2027-01-02T00:00:00.000Z' },
            shells: [{ sessionId: 'session-user-1', host: 'unbound', boundAt: '2027-01-02T00:00:00.000Z' }],
        },
    ];
    assert.deepEqual(logicalKindCounts(sample), { all: 3, resident: 1, a2a: 1, user: 1, human: 0, rotated: 2 });
    assert.deepEqual(filterLogicalSessions(sample, { kind: 'a2a' }).map(s => s.logicalSessionId), ['a2a:job-42']);
    assert.deepEqual(filterLogicalSessions(sample, { rotatedOnly: true }).map(s => s.logicalSessionId), ['sa-pm-1', 'a2a:job-42']);
    assert.deepEqual(filterLogicalSessions(sample, { query: 'worker-s1' }).map(s => s.logicalSessionId), ['a2a:job-42']);
    assert.deepEqual(filterLogicalSessions(sample, { query: 'job-42' }).map(s => s.logicalSessionId), ['a2a:job-42']);
    assert.equal(findLogicalSessionForPhysicalId(sample, 'sess-pm-old')?.logicalSessionId, 'sa-pm-1');
    assert.equal(findLogicalSessionForPhysicalId(sample, 'worker-s1')?.logicalSessionId, 'a2a:job-42');
    assert.equal(findLogicalSessionForPhysicalId(sample, 'missing'), undefined);

    const chain = orderedShellChain(sample[0]!);
    assert.equal(chain.length, 2);
    assert.equal(chain[0]!.index, 1);
    assert.equal(chain[0]!.isRetired, true);
    assert.equal(chain[0]!.isCurrent, false);
    assert.equal(chain[1]!.index, 2);
    assert.equal(chain[1]!.isCurrent, true);
    assert.equal(chain[1]!.isRetired, false);
});

test('collaboration umbrella routing keeps legacy hashes intact and supports telemetry subtab query', () => {
    assert.equal(isCollaborationModule('telemetry'), true);
    assert.equal(isCollaborationModule('tasks'), true);
    assert.equal(isCollaborationModule('cases'), true);
    assert.equal(isCollaborationModule('approvals'), false);
    assert.equal(isCollaborationModule('todos'), false);
    assert.equal(isCollaborationModule('workflows'), false);
    assert.equal(isCollaborationModule('agents'), false);

    assert.equal(moduleFromHash('#acp/telemetry?tab=topology'), 'telemetry');
    assert.equal(telemetrySubtabFromHash('#acp/telemetry?tab=topology'), 'topology');
    assert.equal(telemetrySubtabFromHash('#acp/telemetry?tab=logical'), 'logical');
    assert.equal(telemetrySubtabFromHash('#acp/telemetry?tab=spectrum'), 'spectrum');
    assert.equal(telemetrySubtabFromHash('#acp/telemetry'), 'spectrum');
    assert.equal(hashForModule('telemetry', 'topology'), '#acp/telemetry?tab=topology');
    assert.equal(hashForModule('telemetry', 'logical'), '#acp/telemetry?tab=logical');
    assert.equal(hashForModule('telemetry', 'spectrum'), '#acp/telemetry');
    assert.equal(hashForModule('tasks'), '#acp/tasks');
    assert.equal(hashForModule('cases'), '#acp/cases');
});

test('approval badge counts separate urgent execution/business decisions from governance proposals', () => {
    const counts = { process_request: 1, step_gate: 2, review: 1, handoff: 0, proposal: 5 };
    assert.equal(countUrgentApprovals(counts), 4);
    assert.equal(countGovernanceApprovals(counts), 5);
    assert.equal(countUrgentApprovals({ process_request: 0, step_gate: 0, review: 0, handoff: 0, proposal: 5 }), 0);
    assert.equal(countUrgentApprovals(undefined), 0);
    assert.equal(countGovernanceApprovals(null), 0);
});

test('the other option is inferred from a strict label rule, and ordinary options never match', () => {
    // The plugin keeps a byte-identical copy of this rule; both surfaces are checked against one table.
    const table = JSON.parse(readFileSync(new URL('../../dsh-plugin/test/helpers/other-option-cases.json', import.meta.url), 'utf8')) as { label: string; other: boolean }[];
    for (const item of table) assert.equal(isOtherOptionText(item.label), item.other, `shared case ${item.label}`);
    const other = { question: 'Pick one', options: [{ label: 'A' }, { label: 'C（其他，请说明）' }] };
    assert.equal(inferOtherOptionLabel(other), 'C（其他，请说明）');
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: '其他' }] }), '其他');
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: 'Other' }] }), 'Other');
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: '请说明' }] }), '请说明');
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: 'C（其他/请说明）' }] }), 'C（其他/请说明）');
    // A word that merely CONTAINS the marker is an ordinary option, never the "other" choice.
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: 'Customer data' }] }), undefined);
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: 'Use another branch' }] }), undefined);
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: 'Another option' }] }), undefined);
    // A real "other" option is found even when an ordinary option sits in front of it.
    assert.equal(inferOtherOptionLabel({ question: 'Pick one',
        options: [{ label: 'Customer data' }, { label: 'C（其他/请说明）' }] }), 'C（其他/请说明）');
    // A short description is a hint; a long sentence that merely mentions the word is not.
    assert.equal(inferOtherOptionLabel({ question: 'Pick one', options: [{ label: 'C', description: 'Other — please specify' }] }), 'C');
    assert.equal(inferOtherOptionLabel({ question: 'Pick one',
        options: [{ label: 'D', description: 'Please specify the number of targets' }] }), undefined);
    // An explicit label from the upstream always wins.
    assert.equal(inferOtherOptionLabel({ ...other, otherOptionLabel: 'A' }), 'A');
});

test('selecting the other option keeps the submit disabled until non-blank text is entered', () => {
    const question = { question: 'Pick one', options: [{ label: 'A' }, { label: 'C（其他，请说明）' }] };
    assert.equal(isQuestionAnswered(question, undefined, undefined), false);
    assert.equal(isQuestionAnswered(question, 'A', undefined), true);
    assert.equal(isQuestionAnswered(question, 'C（其他，请说明）', undefined), false);
    assert.equal(isQuestionAnswered(question, 'C（其他，请说明）', '   '), false);
    assert.equal(isQuestionAnswered(question, 'C（其他，请说明）', '  想看测试报告  '), true);
    // Multi-select keeps its old rule unless the other option is among the choices.
    assert.equal(isQuestionAnswered({ ...question, multiSelect: true }, ['A'], undefined), true);
    assert.equal(isQuestionAnswered({ ...question, multiSelect: true }, ['C（其他，请说明）'], ''), false);
    // A free-text question answers nothing when the box only holds whitespace.
    const free = { question: 'Free text' };
    assert.equal(isQuestionAnswered(free, '   ', undefined), false);
    assert.equal(isQuestionAnswered(free, '', undefined), false);
    assert.equal(isQuestionAnswered(free, ' 答复 ', undefined), true);
    // A padded option value still counts as the option it names.
    assert.equal(isQuestionAnswered(question, '  A  ', undefined), true);
});

test('a page answer submits both the legacy value and the structured detail', () => {
    const questions = [
        { question: 'Pick one', options: [{ label: 'A' }, { label: 'C（其他，请说明）' }] },
        { question: 'Free text' },
    ];
    const payload = buildAnswerPayload(questions,
        { 'Pick one': 'C（其他，请说明）', 'Free text': '  自定义答复  ' },
        { 'Pick one': '  想看测试报告  ' });
    assert.deepEqual(payload.answerDetails, {
        'Pick one': { value: 'C（其他，请说明）', otherText: '想看测试报告' },
        'Free text': { value: '自定义答复' },
    });
    // The legacy array is what DSH's selected + custom mapper already understands: no plugin byte change.
    assert.deepEqual(payload.answers, {
        'Pick one': ['C（其他，请说明）', '想看测试报告'],
        'Free text': '自定义答复',
    });
    assert.deepEqual(legacyAnswerForDetail({ value: ['A', 'B'] }), ['A', 'B']);
    assert.deepEqual(legacyAnswerForDetail({ value: 'A', otherText: '  x  ' }), ['A', 'x']);
});

test('answered cards and resolved notices show the explanatory text, not just the option label', () => {
    const question = { question: 'Pick one', options: [{ label: 'A' }, { label: 'C（其他，请说明）' }] };
    const detail = { value: 'C（其他，请说明）', otherText: '想看测试报告' };
    assert.equal(formatAnswerForDisplay(detail, { otherOptionLabel: 'C（其他，请说明）' }), 'C（其他，请说明） · 补充说明：想看测试报告');
    assert.equal(formatAnswerForDisplay(detail), 'C（其他，请说明） · 想看测试报告');
    // Legacy answers stay readable: option label followed by free text.
    assert.equal(formatAnswerForDisplay(['A', 'C（其他，请说明）', '旧答案'], { otherOptionLabel: 'C（其他，请说明）' }), 'A、C（其他，请说明） · 补充说明：旧答案');
    assert.equal(formatAnswerForDisplay('A'), 'A');
    const preview = answerPreviewFromAnswer(
        { 'Pick one': ['C（其他，请说明）', '想看测试报告'] }, { 'Pick one': detail }, [question]);
    assert.equal(preview, 'C（其他，请说明） · 补充说明：想看测试报告');
    assert.equal(answerPreviewFromAnswer({ 'Pick one': 'A' }, undefined, [question]), 'A');
});

test('a legacy multi-select answer keeps every chosen option and separates the free text', () => {
    const question = { question: 'Pick many', options: [{ label: 'A' }, { label: 'C（其他，请说明）' }], multiSelect: true };
    // The offered options tell the choices from the explanation: 'A' is a choice, not part of the text.
    assert.equal(formatAnswerForDisplay(['C（其他，请说明）', 'A', '我的说明'],
        { otherOptionLabel: 'C（其他，请说明）', options: question.options }), 'C（其他，请说明）、A · 补充说明：我的说明');
    assert.equal(answerPreviewFromAnswer({ 'Pick many': ['C（其他，请说明）', 'A', '我的说明'] }, undefined, [question]),
        'C（其他，请说明）、A · 补充说明：我的说明');
    // Without the option list the legacy "marker then text" convention still applies.
    assert.equal(formatAnswerForDisplay(['C（其他，请说明）', 'A', '我的说明'], { otherOptionLabel: 'C（其他，请说明）' }),
        'C（其他，请说明） · 补充说明：A 我的说明');
});
