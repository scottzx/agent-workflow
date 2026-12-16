/**
 * Pure unit tests for `#acp/todos` tree construction, 5-bucket segmented progress bars,
 * milestone `1h / 24h / all` time-window filtering and deterministic stage headlines.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildTodoDependencyGraphs,
    buildTodoTree,
    classifyTodoProgressBucket,
    computeProgressSegments,
    defaultExpandedKeys,
    filterMilestonesByWindow,
    formatMilestoneText,
    formatOriginHeading,
    formatStageHeadline,
    lifecycleForProgressBucket,
    shortSessionCode,
} from '../workbench-ui/src/todos-model.js';
import type { AcpTodoMilestone, AcpTodoRow, AcpTodoSummary } from '../workbench-ui/src/types.js';

function row(partial: Partial<AcpTodoRow> & { todoId: string }): AcpTodoRow {
    return {
        originSessionId: 'origin-1',
        title: `Title ${partial.todoId}`,
        goalPreview: `Goal ${partial.todoId}`,
        lifecycle: 'active',
        readiness: 'dispatchable',
        advancePolicy: 'coordinator',
        submitMode: 'turn_end',
        dependsOn: [],
        order: 0,
        todoRevision: 1,
        contractRevision: 1,
        createdAt: '2026-12-15T06:00:00.000Z',
        updatedAt: '2026-12-15T07:00:00.000Z',
        wake: { scope: 'on_each', notifyOnTerminal: true, nudgeWhenIdle: true },
        jobs: [],
        ...partial,
    };
}

test('classifyTodoProgressBucket and computeProgressSegments exclude superseded from denominator and never count failures as done', () => {
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'terminal', readiness: 'done', terminalReason: 'accepted' }), 'completed');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'terminal', readiness: 'done', terminalReason: 'failed' }), 'failed');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'terminal', readiness: 'done', terminalReason: 'canceled' }), 'failed');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'terminal', readiness: 'done', terminalReason: 'superseded' }), 'superseded');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'blocked_human', readiness: 'human' }), 'attention');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'active', readiness: 'waiting_input' }), 'attention');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'active', readiness: 'awaiting_acceptance' }), 'attention');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'active', readiness: 'in_progress' }), 'in_progress');
    assert.equal(classifyTodoProgressBucket({ lifecycle: 'parked_waiting', readiness: 'waiting_dependency' }), 'pending');

    const progress = computeProgressSegments({
        completed: 2, in_progress: 1, attention: 1, failed: 0, pending: 0, superseded: 3,
    });
    assert.equal(progress.effectiveTotal, 4);
    assert.equal(progress.completionPercent, 50);
    assert.equal(progress.superseded, 3);
    assert.equal(progress.segments.reduce((acc, s) => acc + s.count, 0), 4);
    assert.equal(lifecycleForProgressBucket('attention'), 'blocked_human');
    assert.equal(lifecycleForProgressBucket('completed'), 'terminal');
});

test('buildTodoTree separates origin boards, layers diamond DAGs without duplicating nodes, and handles missing/cyclic deps safely', () => {
    const items: AcpTodoRow[] = [
        row({ todoId: 'a', order: 1, lifecycle: 'terminal', readiness: 'done', terminalReason: 'accepted' }),
        row({ todoId: 'b', order: 2, dependsOn: ['a'], readiness: 'in_progress' }),
        row({ todoId: 'c', order: 3, dependsOn: ['a'], readiness: 'dispatchable' }),
        // Diamond join depends on both b and c, plus an external dependency outside the page.
        row({ todoId: 'd', order: 4, dependsOn: ['b', 'c', 'missing-ext'], lifecycle: 'parked_waiting', readiness: 'waiting_dependency' }),
        // Second origin stays isolated in its own board.
        row({ todoId: 'x', originSessionId: 'origin-2', order: 1, waveId: 'release' }),
    ];

    const boards = buildTodoTree(items);
    assert.equal(boards.length, 2);
    assert.equal(boards[0]!.originSessionId, 'origin-1');
    assert.equal(boards[0]!.waves.length, 3, 'a -> (b, c) -> d forms 3 topological layers');
    assert.deepEqual(
        boards[0]!.waves.map(w => w.entries.map(e => (e.kind === 'todo' ? e.row.todoId : e.jobId))),
        [['a'], ['b', 'c'], ['d']],
    );

    const nodeD = boards[0]!.waves[2]!.entries[0]!;
    assert.equal(nodeD.kind, 'todo');
    assert.deepEqual(
        nodeD.dependencies.map(dep => [dep.todoId, dep.status]),
        [['b', 'in_progress'], ['c', 'pending'], ['missing-ext', 'external']],
    );

    assert.equal(boards[1]!.originSessionId, 'origin-2');
    assert.equal(boards[1]!.waves[0]!.kind, 'wave');
    assert.equal(boards[1]!.waves[0]!.label, 'release');

    // Defensive cycle fallback never throws.
    const cyclic = buildTodoTree([
        row({ todoId: 'c1', dependsOn: ['c2'] }),
        row({ todoId: 'c2', dependsOn: ['c1'] }),
    ]);
    assert.equal(cyclic[0]!.itemCount, 2);
});

test('buildTodoTree groups shared vertical queue jobs into a single QueueGroupNode ordered by step index', () => {
    const sharedJob = {
        jobId: 'job-queue-1',
        active: true,
        isQueueJob: true,
        queueId: 'q-1',
        boundAt: '2026-12-15T06:00:00.000Z',
        executionStatus: 'working',
        currentStepId: 'todo-q2',
        stepIndex: 2,
        stepTotal: 2,
        taskHref: '#acp/tasks/job-queue-1',
        steps: [
            { stepId: 'todo-q1', title: 'Step 1', status: 'passed', asyncTodoId: 'q1' },
            { stepId: 'todo-q2', title: 'Step 2', status: 'running', asyncTodoId: 'q2' },
        ],
    };
    const items: AcpTodoRow[] = [
        row({ todoId: 'q2', order: 2, readiness: 'in_progress', jobs: [sharedJob] }),
        row({ todoId: 'q1', order: 1, lifecycle: 'terminal', readiness: 'done', terminalReason: 'accepted', jobs: [sharedJob] }),
    ];

    const boards = buildTodoTree(items);
    const wave = boards[0]!.waves[0]!;
    assert.equal(wave.entries.length, 1, 'shared queue todos collapse into one queue container');
    const queue = wave.entries[0]!;
    assert.equal(queue.kind, 'queue');
    assert.deepEqual(queue.members.map(m => m.row.todoId), ['q1', 'q2']);
    assert.equal(queue.members[0]!.step?.status, 'passed');
    assert.equal(queue.members[1]!.step?.status, 'running');
    assert.equal(queue.progress.completionPercent, 50);

    // Default expansion expands active waves & queues, collapses completed waves.
    const completedWave = buildTodoTree([
        row({ todoId: 'done-1', waveId: 'w1', lifecycle: 'terminal', readiness: 'done', terminalReason: 'accepted' }),
        row({ todoId: 'act-1', waveId: 'w2', readiness: 'in_progress' }),
    ]);
    const expanded = defaultExpandedKeys(completedWave);
    assert.equal(expanded.has(completedWave[0]!.waves[0]!.key), false, 'completed wave collapsed by default');
    assert.equal(expanded.has(completedWave[0]!.waves[1]!.key), true, 'active wave expanded by default');
});

test('buildTodoDependencyGraphs draws one edge per real dependsOn pair, not per layer', () => {
    const items: AcpTodoRow[] = [
        row({ todoId: 'a', order: 1 }),
        row({ todoId: 'b', order: 2, dependsOn: ['a'] }),
        row({ todoId: 'c', order: 3, dependsOn: ['a'] }),
        row({ todoId: 'd', order: 4, dependsOn: ['b', 'c', 'missing-ext'] }),
        row({ todoId: 'x', originSessionId: 'origin-2', order: 1 }),
    ];

    const graphs = buildTodoDependencyGraphs(items);
    assert.equal(graphs.length, 2);
    const graph = graphs[0]!;
    assert.equal(graph.originSessionId, 'origin-1');
    assert.deepEqual(
        graph.nodes.map(node => [node.todoId, node.column]).sort(),
        [['a', 0], ['b', 1], ['c', 1], ['d', 2]],
    );
    assert.deepEqual(
        graph.edges.map(edge => edge.edgeId),
        ['a->b', 'a->c', 'b->d', 'c->d'],
        'the diamond has four explicit edges — no invented layer-to-layer edges',
    );
    assert.deepEqual(graph.edges.map(edge => [edge.fromKey, edge.toKey]).every(([from, to]) => String(from).startsWith('todo:origin-1:') && String(to).startsWith('todo:origin-1:')), true);
    assert.deepEqual(graph.externalDependencies, [{ todoId: 'd', depId: 'missing-ext' }]);
    const d = graph.nodes.find(node => node.todoId === 'd')!;
    assert.equal(d.dependencyCount, 2);
    assert.deepEqual(d.externalDependencyIds, ['missing-ext']);
    assert.equal(graph.nodes.find(node => node.todoId === 'a')!.dependentCount, 2);
    assert.equal(graph.edges.every(edge => !edge.backward && !edge.skip), true);
    assert.equal(graph.nodes.every(node => node.x >= 0 && node.y >= 0 && node.x + node.width <= graph.width), true);
    assert.equal(graph.cycleTodoIds.length, 0);
    assert.equal(graphs[1]!.edges.length, 0, 'another origin never creates cross-board edges');
});

test('buildTodoDependencyGraphs marks a spanning dependency as a top arch and keeps cycles drawable', () => {
    const spanning = buildTodoDependencyGraphs([
        row({ todoId: 'a', order: 1 }),
        row({ todoId: 'b', order: 2, dependsOn: ['a'] }),
        row({ todoId: 'c', order: 3, dependsOn: ['a', 'b'] }),
    ])[0]!;
    assert.equal(spanning.edges.find(edge => edge.edgeId === 'a->c')!.skip, true);
    assert.equal(spanning.edges.find(edge => edge.edgeId === 'a->b')!.skip, false);
    assert.match(spanning.edges.find(edge => edge.edgeId === 'a->c')!.path, /^M /);

    const cyclic = buildTodoDependencyGraphs([
        row({ todoId: 'c1', dependsOn: ['c2'] }),
        row({ todoId: 'c2', dependsOn: ['c1'] }),
    ])[0]!;
    assert.deepEqual([...cyclic.cycleTodoIds].sort(), ['c1', 'c2']);
    assert.equal(cyclic.edges.length, 2);
    assert.equal(cyclic.edges.every(edge => edge.backward), true);
    assert.equal(cyclic.nodes.length, 2, 'both ends of the cycle still render as nodes');
});

test('filterMilestonesByWindow filters 1h, 24h and all windows accurately', () => {
    const now = Date.parse('2026-12-15T12:00:00.000Z');
    const milestones: AcpTodoMilestone[] = [
        { id: 'm1', kind: 'todo_accepted', at: '2026-12-15T11:30:00.000Z', originSessionId: 'o1', title: 'Recent 30m' },
        { id: 'm2', kind: 'step_passed', at: '2026-12-15T05:00:00.000Z', originSessionId: 'o1', title: '7h ago' },
        { id: 'm3', kind: 'wave_settled', at: '2026-12-13T10:00:00.000Z', originSessionId: 'o1', title: '2d ago' },
    ];
    assert.deepEqual(filterMilestonesByWindow(milestones, '1h', now).map(m => m.id), ['m1']);
    assert.deepEqual(filterMilestonesByWindow(milestones, '24h', now).map(m => m.id), ['m1', 'm2']);
    assert.deepEqual(filterMilestonesByWindow(milestones, 'all', now).map(m => m.id), ['m1', 'm2', 'm3']);
});

test('formatStageHeadline and formatMilestoneText produce clean bilingual copy', () => {
    const summary: AcpTodoSummary = {
        total: 5,
        effectiveTotal: 4,
        completionPercent: 50,
        buckets: { completed: 2, in_progress: 1, attention: 1, failed: 0, pending: 0, superseded: 1 },
        readinessCounts: { waiting_dependency: 0, dispatchable: 0, awaiting_acceptance: 0, human: 1, done: 3, in_progress: 1, waiting_input: 0 },
        waves: [
            { key: 'w1', kind: 'wave', label: 'w1', order: 0, total: 2, buckets: { completed: 2, in_progress: 0, attention: 0, failed: 0, pending: 0, superseded: 0 }, status: 'completed' },
            { key: 'w2', kind: 'wave', label: 'w2', order: 1, total: 2, buckets: { completed: 0, in_progress: 1, attention: 1, failed: 0, pending: 0, superseded: 0 }, status: 'attention' },
        ],
        attentionItems: [],
        inFlightItems: [],
        milestones: [],
        watchdog: { nudgedOrigins: 0, totalNudgesInEpoch: 0, circuitOpenOrigins: [] },
        visibleOrigins: ['origin-1'],
    };
    const zh = formatStageHeadline(summary, 'zh-CN');
    const en = formatStageHeadline(summary, 'en');
    assert.match(zh, /第 2\/2 阶段/);
    assert.match(zh, /已完成 2\/4（50%）/);
    assert.match(zh, /1 项需关注/);
    assert.match(en, /Wave 2\/2/);
    assert.match(en, /2\/4 accepted \(50%\)/);

    const blocked = formatMilestoneText({
        id: 'm-block',
        kind: 'step_blocked',
        at: '2026-12-15T11:00:00.000Z',
        originSessionId: 'origin-1',
        title: 'Build',
        stepTitle: 'Run lint',
        blockedReason: 'bounce_limit_exceeded',
    }, 'zh-CN');
    assert.match(blocked, /步骤阻塞「Run lint」（打回超限）/);
});

test('formatOriginHeading resolves session title, workspace fallback, and short code without raw UUID clutter', () => {
    const uuid = '01a2638e-4877-736a-8606-820d17ab2010';
    assert.equal(shortSessionCode(uuid), '01a2638e…');
    assert.equal(shortSessionCode('session-e7c370f7-577f-4a37-bcc7-5474ef51d10e'), 'e7c370f7…');
    assert.equal(shortSessionCode('origin-1'), 'origin-1');

    const withBoth = formatOriginHeading(uuid, {
        [uuid]: { sessionTitle: '语音输入法验收', workspaceLabel: 'voice_type' },
    }, 'zh-CN');
    assert.deepEqual(withBoth, { title: '语音输入法验收', workspace: 'voice_type', shortCode: '01a2638e…' });

    const workspaceOnly = formatOriginHeading(uuid, {
        [uuid]: { workspaceLabel: 'voice_type' },
    }, 'zh-CN');
    assert.deepEqual(workspaceOnly, { title: 'voice_type', shortCode: '01a2638e…' });

    const fallbackZh = formatOriginHeading(uuid, undefined, 'zh-CN');
    assert.deepEqual(fallbackZh, { title: '会话 01a2638e…', shortCode: '01a2638e…' });

    const fallbackEn = formatOriginHeading(uuid, {}, 'en');
    assert.deepEqual(fallbackEn, { title: 'Session 01a2638e…', shortCode: '01a2638e…' });
});
