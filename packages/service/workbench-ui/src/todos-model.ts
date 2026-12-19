/**
 * Pure, DOM-free view-model for `#acp/todos` — segmented progress bars, collapsible task trees
 * (Board -> Wave/Layer -> Vertical Queue Group / Todo Node -> Steps), the explicit dependsOn
 * dependency graph, milestone time-window filtering (`1h` / `24h` / `all`) and bilingual stage
 * summaries.
 *
 * Every function here is deterministic and side-effect-free so Node tests verify all graph/tree
 * and summary edge cases without mounting Preact.
 */
import { blockedReasonLabel, type GlossaryLanguage } from './glossary.js';
import type {
    AcpTodoJob,
    AcpTodoLifecycle,
    AcpTodoMilestone,
    AcpTodoMilestoneWindow,
    AcpTodoProgressBucket,
    AcpTodoProgressBuckets,
    AcpTodoRow,
    AcpTodoStep,
    AcpTodoSummary,
    AcpTodoTraceEstimate,
    AcpTodoTraceProjection,
    AcpTodoTraceStats,
} from './types.js';

export type ProgressSegmentBucket = 'completed' | 'in_progress' | 'attention' | 'failed' | 'pending';

export const PROGRESS_SEGMENT_ORDER: readonly ProgressSegmentBucket[] = [
    'completed',
    'in_progress',
    'attention',
    'failed',
    'pending',
];

export interface ProgressSegment {
    bucket: ProgressSegmentBucket;
    count: number;
    percent: number;
}

export interface ProgressBarModel {
    effectiveTotal: number;
    completionPercent: number;
    superseded: number;
    segments: ProgressSegment[];
}

export interface TodoDependencyChip {
    todoId: string;
    title?: string;
    status: 'satisfied' | 'in_progress' | 'attention' | 'failed' | 'pending' | 'external';
    targetNodeKey?: string;
}

export interface TodoTreeNode {
    kind: 'todo';
    key: string;
    row: AcpTodoRow;
    bucket: AcpTodoProgressBucket;
    activeJob?: AcpTodoJob;
    pastJobs: AcpTodoJob[];
    steps: AcpTodoStep[];
    dependencies: TodoDependencyChip[];
}

export interface TodoQueueMember {
    key: string;
    row: AcpTodoRow;
    bucket: AcpTodoProgressBucket;
    step?: AcpTodoStep;
    dependencies: TodoDependencyChip[];
}

export interface TodoQueueGroupNode {
    kind: 'queue';
    key: string;
    originSessionId: string;
    jobId: string;
    queueId?: string;
    taskHref: string;
    executionStatus?: string;
    currentStepId?: string;
    stepIndex?: number;
    stepTotal?: number;
    buckets: AcpTodoProgressBuckets;
    progress: ProgressBarModel;
    members: TodoQueueMember[];
}

export type TodoWaveEntry = TodoTreeNode | TodoQueueGroupNode;

export interface TodoWaveGroup {
    key: string;
    kind: 'wave' | 'layer';
    label: string;
    layerDepth: number;
    originSessionId: string;
    buckets: AcpTodoProgressBuckets;
    progress: ProgressBarModel;
    status: 'completed' | 'active' | 'attention' | 'failed' | 'pending';
    entries: TodoWaveEntry[];
    itemCount: number;
}

export interface TodoBoardTree {
    key: string;
    originSessionId: string;
    buckets: AcpTodoProgressBuckets;
    progress: ProgressBarModel;
    itemCount: number;
    waves: TodoWaveGroup[];
}

export interface OriginHeadingDisplay {
    /** Primary human-readable heading (session title, workspace label, or short fallback). */
    title: string;
    /** Optional workspace badge when both sessionTitle and workspaceLabel exist. */
    workspace?: string;
    /** Compact short code for the raw originSessionId (full ID goes in tooltip `title`). */
    shortCode: string;
}

/** Compact display form for long session IDs / UUIDs (`01a2638e…`). */
export function shortSessionCode(sessionId: string): string {
    const trimmed = sessionId.trim();
    if (trimmed.length <= 12) return trimmed;
    const stripped = trimmed.startsWith('session-') ? trimmed.slice('session-'.length) : trimmed;
    return stripped.length > 10 ? `${stripped.slice(0, 8)}…` : stripped;
}

/**
 * Resolve a readable group heading for an `originSessionId`:
 * 1. `sessionTitle` (plus optional `workspaceLabel` tag)
 * 2. `workspaceLabel`
 * 3. Fallback `会话 <shortCode>` / `Session <shortCode>`
 */
export function formatOriginHeading(
    originSessionId: string,
    originMeta?: Record<string, { sessionTitle?: string; workspaceLabel?: string }> | null,
    language: GlossaryLanguage = 'zh-CN',
): OriginHeadingDisplay {
    const meta = originMeta?.[originSessionId];
    const shortCode = shortSessionCode(originSessionId);
    const sessionTitle = meta?.sessionTitle?.trim();
    const workspaceLabel = meta?.workspaceLabel?.trim();
    if (sessionTitle) {
        return {
            title: sessionTitle,
            ...(workspaceLabel && workspaceLabel !== sessionTitle ? { workspace: workspaceLabel } : {}),
            shortCode,
        };
    }
    if (workspaceLabel) {
        return {
            title: workspaceLabel,
            shortCode,
        };
    }
    return {
        title: language === 'zh-CN' ? `会话 ${shortCode}` : `Session ${shortCode}`,
        shortCode,
    };
}

export function emptyBuckets(): AcpTodoProgressBuckets {
    return { completed: 0, in_progress: 0, attention: 0, failed: 0, pending: 0, superseded: 0 };
}

/** Mutually exclusive progress bucket; matches backend `classifyWorkbenchTodoBucket` 1:1. */
export function classifyTodoProgressBucket(row: Pick<AcpTodoRow, 'lifecycle' | 'readiness' | 'terminalReason'>): AcpTodoProgressBucket {
    if (row.lifecycle === 'terminal') {
        if (row.terminalReason === 'superseded') return 'superseded';
        if (row.terminalReason === 'failed' || row.terminalReason === 'canceled') return 'failed';
        return 'completed';
    }
    if (
        row.lifecycle === 'blocked_human'
        || row.readiness === 'human'
        || row.readiness === 'waiting_input'
        || row.readiness === 'awaiting_acceptance'
    ) {
        return 'attention';
    }
    if (row.readiness === 'in_progress') return 'in_progress';
    return 'pending';
}

/** Compute 5-segment progress percentages excluding `superseded` from the denominator. */
export function computeProgressSegments(buckets: AcpTodoProgressBuckets): ProgressBarModel {
    const effectiveTotal = buckets.completed + buckets.in_progress + buckets.attention + buckets.failed + buckets.pending;
    const completionPercent = effectiveTotal > 0 ? Math.round((buckets.completed / effectiveTotal) * 100) : 0;
    const segments: ProgressSegment[] = PROGRESS_SEGMENT_ORDER.map(bucket => ({
        bucket,
        count: buckets[bucket],
        percent: effectiveTotal > 0 ? (buckets[bucket] / effectiveTotal) * 100 : 0,
    }));
    return { effectiveTotal, completionPercent, superseded: buckets.superseded, segments };
}

function waveStatusFromBuckets(buckets: AcpTodoProgressBuckets): TodoWaveGroup['status'] {
    if (buckets.attention > 0) return 'attention';
    if (buckets.in_progress > 0) return 'active';
    if (buckets.failed > 0) return 'failed';
    const effective = buckets.completed + buckets.in_progress + buckets.attention + buckets.failed + buckets.pending;
    if (effective > 0 && buckets.completed === effective) return 'completed';
    if (effective === 0 && buckets.superseded > 0) return 'completed';
    return 'pending';
}

function explicitWaveLabel(row: Pick<AcpTodoRow, 'waveId' | 'waveKey'>): string | undefined {
    if (row.waveId && row.waveId.trim()) return row.waveId.trim();
    if (row.waveKey?.startsWith('wave:')) {
        const raw = row.waveKey.slice('wave:'.length).trim();
        if (raw) return raw;
    }
    return undefined;
}

/** Cycle-safe Kahn topological depth for todos inside one origin board. */
function computeLayerDepths(rows: readonly AcpTodoRow[]): Map<string, number> {
    return computeTodoGraphDepths(rows).depth;
}

/**
 * One shared definition of depth for the tree's layer groups and the dependency graph's columns:
 * Kahn topological levels plus the ids Kahn could not settle (a dependency cycle, or a node
 * downstream of one). Unsettled nodes receive the same defensive fallback depth in both views.
 */
function computeTodoGraphDepths(rows: readonly AcpTodoRow[]): { depth: Map<string, number>; cycleTodoIds: string[] } {
    const byId = new Map(rows.map(row => [row.todoId, row]));
    const indegree = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const row of rows) {
        indegree.set(row.todoId, 0);
        children.set(row.todoId, []);
    }
    for (const row of rows) {
        let count = 0;
        for (const dep of row.dependsOn) {
            if (!byId.has(dep) || dep === row.todoId) continue;
            count += 1;
            children.get(dep)!.push(row.todoId);
        }
        indegree.set(row.todoId, count);
    }
    const depth = new Map<string, number>();
    const queue = rows
        .filter(row => (indegree.get(row.todoId) ?? 0) === 0)
        .sort((a, b) => (a.order - b.order) || a.todoId.localeCompare(b.todoId));
    for (const row of queue) depth.set(row.todoId, 0);
    const settled = new Set<string>();
    while (queue.length) {
        const current = queue.shift()!;
        settled.add(current.todoId);
        const d = depth.get(current.todoId) ?? 0;
        for (const childId of children.get(current.todoId) ?? []) {
            depth.set(childId, Math.max(depth.get(childId) ?? 0, d + 1));
            const next = (indegree.get(childId) ?? 1) - 1;
            indegree.set(childId, next);
            if (next === 0) queue.push(byId.get(childId)!);
        }
    }
    const fallback = depth.size ? Math.max(...depth.values()) + 1 : 0;
    const cycleTodoIds: string[] = [];
    for (const row of rows) {
        if (!depth.has(row.todoId)) depth.set(row.todoId, fallback);
        if (!settled.has(row.todoId)) cycleTodoIds.push(row.todoId);
    }
    return { depth, cycleTodoIds };
}

function resolveDependencies(
    row: AcpTodoRow,
    byId: ReadonlyMap<string, AcpTodoRow>,
    nodeKeyOf: (todoId: string) => string,
): TodoDependencyChip[] {
    return row.dependsOn.map(depId => {
        const target = byId.get(depId);
        if (!target) return { todoId: depId, status: 'external' };
        const bucket = classifyTodoProgressBucket(target);
        const status: TodoDependencyChip['status'] =
            bucket === 'completed' ? 'satisfied'
                : bucket === 'superseded' ? 'satisfied'
                    : bucket;
        return {
            todoId: depId,
            title: target.title,
            status,
            targetNodeKey: nodeKeyOf(depId),
        };
    });
}

function activeJobOf(row: AcpTodoRow): AcpTodoJob | undefined {
    return row.jobs.find(job => job.active) ?? row.jobs[row.jobs.length - 1];
}

function isSharedQueueJob(job: AcpTodoJob | undefined): job is AcpTodoJob {
    return Boolean(job && job.active && (job.isQueueJob === true || job.steps.filter(s => Boolean(s.asyncTodoId)).length >= 2));
}

/**
 * Build the collapsible Board -> Wave/Layer -> (Queue Group | Todo Node) -> Steps tree.
 * Safe on partial pages, filtered subsets, diamond dependencies and unexpected cycles.
 */
export function buildTodoTree(items: readonly AcpTodoRow[]): TodoBoardTree[] {
    const groupedByOrigin = new Map<string, AcpTodoRow[]>();
    for (const item of items) {
        const list = groupedByOrigin.get(item.originSessionId) ?? [];
        list.push(item);
        groupedByOrigin.set(item.originSessionId, list);
    }
    const origins = [...groupedByOrigin.keys()].sort();
    return origins.map(originSessionId => {
        const rows = (groupedByOrigin.get(originSessionId) ?? [])
            .slice()
            .sort((a, b) => (a.order - b.order) || a.todoId.localeCompare(b.todoId));
        const byId = new Map(rows.map(row => [row.todoId, row]));
        const depths = computeLayerDepths(rows);
        const nodeKeyOf = (todoId: string) => `todo:${originSessionId}:${todoId}`;
        const boardBuckets = emptyBuckets();

        // Group into explicit waves or topological layers.
        const rawWaves = new Map<string, {
            key: string; kind: 'wave' | 'layer'; label: string; minDepth: number; minOrder: number; rows: AcpTodoRow[];
        }>();
        for (const row of rows) {
            boardBuckets[classifyTodoProgressBucket(row)] += 1;
            const explicit = explicitWaveLabel(row);
            const depth = depths.get(row.todoId) ?? 0;
            const groupId = explicit !== undefined ? `wave:${explicit}` : `layer:${depth}`;
            const group = rawWaves.get(groupId) ?? {
                key: `wave:${originSessionId}:${groupId}`,
                kind: explicit !== undefined ? 'wave' as const : 'layer' as const,
                label: explicit !== undefined ? explicit : String(depth + 1),
                minDepth: depth,
                minOrder: row.order,
                rows: [],
            };
            group.minDepth = Math.min(group.minDepth, depth);
            group.minOrder = Math.min(group.minOrder, row.order);
            group.rows.push(row);
            rawWaves.set(groupId, group);
        }

        const sortedWaveSpecs = [...rawWaves.values()].sort(
            (a, b) => (a.minDepth - b.minDepth) || (a.minOrder - b.minOrder) || a.key.localeCompare(b.key),
        );

        const waves: TodoWaveGroup[] = sortedWaveSpecs.map(spec => {
            const waveBuckets = emptyBuckets();
            // Detect vertical queue jobs shared by >= 2 todos inside this wave.
            const queueCounts = new Map<string, AcpTodoRow[]>();
            for (const row of spec.rows) {
                waveBuckets[classifyTodoProgressBucket(row)] += 1;
                const active = activeJobOf(row);
                if (isSharedQueueJob(active)) {
                    const members = queueCounts.get(active.jobId) ?? [];
                    members.push(row);
                    queueCounts.set(active.jobId, members);
                }
            }

            const entries: TodoWaveEntry[] = [];
            const emittedQueues = new Set<string>();

            for (const row of spec.rows) {
                const active = activeJobOf(row);
                const sharedMembers = active && isSharedQueueJob(active) ? queueCounts.get(active.jobId) : undefined;
                if (active && sharedMembers && sharedMembers.length >= 2) {
                    if (emittedQueues.has(active.jobId)) continue;
                    emittedQueues.add(active.jobId);
                    const stepIndexByTodo = new Map<string, number>();
                    const stepByTodo = new Map<string, AcpTodoStep>();
                    active.steps.forEach((step, idx) => {
                        if (step.asyncTodoId) {
                            stepIndexByTodo.set(step.asyncTodoId, idx);
                            stepByTodo.set(step.asyncTodoId, step);
                        }
                    });
                    const orderedMembers = sharedMembers.slice().sort((a, b) => {
                        const sa = stepIndexByTodo.get(a.todoId);
                        const sb = stepIndexByTodo.get(b.todoId);
                        if (sa !== undefined && sb !== undefined && sa !== sb) return sa - sb;
                        return (a.order - b.order) || a.todoId.localeCompare(b.todoId);
                    });
                    const queueBuckets = emptyBuckets();
                    const members: TodoQueueMember[] = orderedMembers.map(member => {
                        const bucket = classifyTodoProgressBucket(member);
                        queueBuckets[bucket] += 1;
                        return {
                            key: nodeKeyOf(member.todoId),
                            row: member,
                            bucket,
                            step: stepByTodo.get(member.todoId),
                            dependencies: resolveDependencies(member, byId, nodeKeyOf),
                        };
                    });
                    entries.push({
                        kind: 'queue',
                        key: `queue:${originSessionId}:${active.jobId}`,
                        originSessionId,
                        jobId: active.jobId,
                        ...(active.queueId ? { queueId: active.queueId } : {}),
                        taskHref: active.taskHref,
                        ...(active.executionStatus ? { executionStatus: active.executionStatus } : {}),
                        ...(active.currentStepId ? { currentStepId: active.currentStepId } : {}),
                        ...(active.stepIndex !== undefined ? { stepIndex: active.stepIndex } : {}),
                        ...(active.stepTotal !== undefined ? { stepTotal: active.stepTotal } : {}),
                        buckets: queueBuckets,
                        progress: computeProgressSegments(queueBuckets),
                        members,
                    });
                    continue;
                }

                const pastJobs = row.jobs.filter(job => job !== active);
                entries.push({
                    kind: 'todo',
                    key: nodeKeyOf(row.todoId),
                    row,
                    bucket: classifyTodoProgressBucket(row),
                    ...(active ? { activeJob: active } : {}),
                    pastJobs,
                    steps: active?.steps ?? [],
                    dependencies: resolveDependencies(row, byId, nodeKeyOf),
                });
            }

            return {
                key: spec.key,
                kind: spec.kind,
                label: spec.label,
                layerDepth: spec.minDepth,
                originSessionId,
                buckets: waveBuckets,
                progress: computeProgressSegments(waveBuckets),
                status: waveStatusFromBuckets(waveBuckets),
                entries,
                itemCount: spec.rows.length,
            };
        });

        return {
            key: `board:${originSessionId}`,
            originSessionId,
            buckets: boardBuckets,
            progress: computeProgressSegments(boardBuckets),
            itemCount: rows.length,
            waves,
        };
    });
}

// ---------------------------------------------------------------------------------------------
// Dependency graph view model — the real `dependsOn` edges, not the layer buckets.
// ---------------------------------------------------------------------------------------------

export const TODO_GRAPH_NODE_WIDTH = 236;
export const TODO_GRAPH_NODE_HEIGHT = 68;
export const TODO_GRAPH_COLUMN_GAP = 64;
export const TODO_GRAPH_ROW_GAP = 14;
export const TODO_GRAPH_PADDING = 16;

export interface TodoDependencyGraphNode {
    key: string;
    todoId: string;
    row: AcpTodoRow;
    bucket: AcpTodoProgressBucket;
    /** 0-based longest-path depth, used only as the layout column (not shown as a label). */
    column: number;
    rowIndex: number;
    x: number;
    y: number;
    width: number;
    height: number;
    /** In-board `dependsOn` edges in / out of this todo. */
    dependencyCount: number;
    dependentCount: number;
    /** `dependsOn` ids that do not resolve inside this origin board (never drawn as edges). */
    externalDependencyIds: string[];
}

export interface TodoDependencyGraphEdge {
    edgeId: string;
    fromTodoId: string;
    toTodoId: string;
    fromKey: string;
    toKey: string;
    path: string;
    /** Points at the same or an earlier column (e.g. a cycle edge): drawn as a bottom arc. */
    backward: boolean;
    /** Forward edge that spans a full column: drawn as a top arch so it never crosses a box. */
    skip: boolean;
}

export interface TodoDependencyGraphExternalDependency {
    todoId: string;
    depId: string;
}

export interface TodoDependencyGraph {
    key: string;
    originSessionId: string;
    nodes: TodoDependencyGraphNode[];
    edges: TodoDependencyGraphEdge[];
    externalDependencies: TodoDependencyGraphExternalDependency[];
    /** Ids Kahn could not settle: a dependency cycle, or a node downstream of one. */
    cycleTodoIds: string[];
    width: number;
    height: number;
}

/** Longest-path distance-based column used by one dependency graph. */
function todoGraphSkipLift(span: number): number {
    return Math.min(72, 22 + Math.max(0, span - 1) * 12);
}

/**
 * Build one node-link dependency graph per origin board. Every edge is a real `dependsOn` pair
 * (from the prerequisite to the todo that depends on it) — never a same-layer implication. The
 * column is only a layout aid: topological depth keeps arrows mostly left → right, while explicit
 * `skip` arches and `backward` arcs still draw every edge even when it crosses columns or loops.
 */
export function buildTodoDependencyGraphs(rows: readonly AcpTodoRow[]): TodoDependencyGraph[] {
    const grouped = new Map<string, AcpTodoRow[]>();
    for (const row of rows) {
        const list = grouped.get(row.originSessionId) ?? [];
        list.push(row);
        grouped.set(row.originSessionId, list);
    }
    return [...grouped.keys()].sort().map(originSessionId =>
        buildTodoDependencyGraph(originSessionId, grouped.get(originSessionId)!));
}

function buildTodoDependencyGraph(originSessionId: string, source: readonly AcpTodoRow[]): TodoDependencyGraph {
    const rows = source.slice().sort((a, b) => (a.order - b.order) || a.todoId.localeCompare(b.todoId));
    const byId = new Map(rows.map(row => [row.todoId, row]));
    const { depth, cycleTodoIds } = computeTodoGraphDepths(rows);

    const columnRows = new Map<number, AcpTodoRow[]>();
    for (const row of rows) {
        const column = depth.get(row.todoId) ?? 0;
        const list = columnRows.get(column) ?? [];
        list.push(row);
        columnRows.set(column, list);
    }
    const columns = [...columnRows.keys()].sort((a, b) => a - b);
    const maxRows = Math.max(1, ...columns.map(column => columnRows.get(column)!.length));

    const externalDependencies: TodoDependencyGraphExternalDependency[] = [];
    const externalByTodo = new Map<string, string[]>();
    const dependencyCount = new Map<string, number>();
    const dependentCount = new Map<string, number>();
    const edgePairs: { fromId: string; toId: string; fromColumn: number; toColumn: number }[] = [];
    const seenEdges = new Set<string>();

    for (const row of rows) {
        const seenDeps = new Set<string>();
        let internal = 0;
        for (const depId of row.dependsOn) {
            if (depId === row.todoId || seenDeps.has(depId)) continue;
            seenDeps.add(depId);
            if (!byId.has(depId)) {
                externalDependencies.push({ todoId: row.todoId, depId });
                const list = externalByTodo.get(row.todoId) ?? [];
                list.push(depId);
                externalByTodo.set(row.todoId, list);
                continue;
            }
            internal += 1;
            const edgeKey = `${depId}->${row.todoId}`;
            if (seenEdges.has(edgeKey)) continue;
            seenEdges.add(edgeKey);
            dependentCount.set(depId, (dependentCount.get(depId) ?? 0) + 1);
            edgePairs.push({
                fromId: depId,
                toId: row.todoId,
                fromColumn: depth.get(depId) ?? 0,
                toColumn: depth.get(row.todoId) ?? 0,
            });
        }
        dependencyCount.set(row.todoId, internal);
    }

    let maxSkipLift = 0;
    for (const pair of edgePairs) {
        const span = pair.toColumn - pair.fromColumn;
        if (span > 1) maxSkipLift = Math.max(maxSkipLift, todoGraphSkipLift(span));
    }
    const topPad = TODO_GRAPH_PADDING + (maxSkipLift > 0 ? maxSkipLift + 12 : 0);

    const nodes: TodoDependencyGraphNode[] = [];
    columns.forEach((column, columnIndex) => {
        const list = columnRows.get(column)!;
        list.forEach((row, rowIndex) => {
            nodes.push({
                key: `todo:${originSessionId}:${row.todoId}`,
                todoId: row.todoId,
                row,
                bucket: classifyTodoProgressBucket(row),
                column,
                rowIndex,
                x: TODO_GRAPH_PADDING + columnIndex * (TODO_GRAPH_NODE_WIDTH + TODO_GRAPH_COLUMN_GAP),
                y: topPad + rowIndex * (TODO_GRAPH_NODE_HEIGHT + TODO_GRAPH_ROW_GAP),
                width: TODO_GRAPH_NODE_WIDTH,
                height: TODO_GRAPH_NODE_HEIGHT,
                dependencyCount: dependencyCount.get(row.todoId) ?? 0,
                dependentCount: dependentCount.get(row.todoId) ?? 0,
                externalDependencyIds: externalByTodo.get(row.todoId) ?? [],
            });
        });
    });
    const nodeByTodoId = new Map(nodes.map(node => [node.todoId, node]));

    const edges: TodoDependencyGraphEdge[] = [];
    let backwardLane = 0;
    let lowest = 0;
    for (const pair of edgePairs) {
        const from = nodeByTodoId.get(pair.fromId)!;
        const to = nodeByTodoId.get(pair.toId)!;
        let path: string;
        let skip = false;
        let backward = false;
        if (pair.toColumn > pair.fromColumn + 1) {
            skip = true;
            const x1 = from.x + from.width / 2;
            const y1 = from.y;
            const x2 = to.x + to.width / 2;
            const y2 = to.y;
            const lift = todoGraphSkipLift(pair.toColumn - pair.fromColumn);
            path = `M ${x1} ${y1} C ${x1} ${y1 - lift}, ${x2} ${y2 - lift}, ${x2} ${y2}`;
        } else if (pair.toColumn > pair.fromColumn) {
            const x1 = from.x + from.width;
            const y1 = from.y + from.height / 2;
            const x2 = to.x;
            const y2 = to.y + to.height / 2;
            const bend = Math.max(24, (x2 - x1) / 2);
            path = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
        } else {
            backward = true;
            const x1 = from.x + from.width / 2;
            const y1 = from.y + from.height;
            const x2 = to.x + to.width / 2;
            const y2 = to.y + to.height;
            const drop = 24 + backwardLane++ * 20 + Math.abs(from.rowIndex - to.rowIndex) * 4;
            path = `M ${x1} ${y1} C ${x1} ${y1 + drop}, ${x2} ${y2 + drop}, ${x2} ${y2}`;
            lowest = Math.max(lowest, Math.max(y1, y2) + drop + 12);
        }
        edges.push({
            edgeId: `${pair.fromId}->${pair.toId}`,
            fromTodoId: pair.fromId,
            toTodoId: pair.toId,
            fromKey: from.key,
            toKey: to.key,
            path,
            backward,
            skip,
        });
    }

    const width = TODO_GRAPH_PADDING * 2
        + Math.max(1, columns.length) * TODO_GRAPH_NODE_WIDTH
        + Math.max(0, columns.length - 1) * TODO_GRAPH_COLUMN_GAP;
    const baseHeight = topPad + maxRows * TODO_GRAPH_NODE_HEIGHT
        + Math.max(0, maxRows - 1) * TODO_GRAPH_ROW_GAP + TODO_GRAPH_PADDING;

    return {
        key: `graph:${originSessionId}`,
        originSessionId,
        nodes,
        edges,
        externalDependencies,
        cycleTodoIds,
        width,
        height: Math.max(baseHeight, lowest),
    };
}

/**
 * Default expansion state: expand active/attention/failed waves & queues, collapse fully completed
 * historical waves so long multi-wave boards stay immediately scannable.
 */
export function defaultExpandedKeys(boards: readonly TodoBoardTree[]): Set<string> {
    const expanded = new Set<string>();
    const multiBoard = boards.length > 1;
    for (const board of boards) {
        const boardAllDone = board.progress.effectiveTotal > 0
            && board.buckets.completed === board.progress.effectiveTotal
            && board.buckets.attention === 0
            && board.buckets.in_progress === 0
            && board.buckets.failed === 0;
        if (!multiBoard || !boardAllDone) expanded.add(board.key);

        let expandedAnyWave = false;
        for (const wave of board.waves) {
            if (wave.status === 'attention' || wave.status === 'active' || wave.status === 'failed') {
                expanded.add(wave.key);
                expandedAnyWave = true;
            }
        }
        if (!expandedAnyWave) {
            const firstPending = board.waves.find(wave => wave.status === 'pending');
            if (firstPending) expanded.add(firstPending.key);
        }

        for (const wave of board.waves) {
            for (const entry of wave.entries) {
                if (entry.kind === 'queue') {
                    if (entry.buckets.attention > 0 || entry.buckets.in_progress > 0 || entry.buckets.failed > 0) {
                        expanded.add(entry.key);
                    }
                } else if (entry.steps.length > 1 && (entry.bucket === 'attention' || entry.bucket === 'in_progress')) {
                    expanded.add(entry.key);
                }
            }
        }
    }
    return expanded;
}

/** Filter milestones by `'1h' | '24h' | 'all'` window against `nowMs` (defaults to `Date.now()`). */
export function filterMilestonesByWindow(
    milestones: readonly AcpTodoMilestone[],
    window: AcpTodoMilestoneWindow,
    nowMs = Date.now(),
): AcpTodoMilestone[] {
    if (window === 'all') return [...milestones];
    const maxAgeMs = window === '1h' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const cutoff = nowMs - maxAgeMs;
    return milestones.filter(item => {
        const parsed = Date.parse(item.at);
        return Number.isFinite(parsed) && parsed >= cutoff;
    });
}

/** Deterministic bilingual one-line stage headline derived solely from ledger summary facts. */
export function formatStageHeadline(summary: AcpTodoSummary, lang: GlossaryLanguage = 'zh-CN'): string {
    const zh = lang === 'zh-CN';
    const { buckets, effectiveTotal, completionPercent, waves } = summary;
    if (summary.total === 0) {
        return zh ? '当前暂无异步待办计划' : 'No async todo plan yet';
    }
    if (effectiveTotal === 0 && buckets.superseded > 0) {
        return zh
            ? `全部 ${buckets.superseded} 项历史待办已被替代`
            : `All ${buckets.superseded} historical todos have been superseded`;
    }
    if (buckets.completed === effectiveTotal && buckets.attention === 0 && buckets.in_progress === 0 && buckets.failed === 0) {
        return zh
            ? `全部 ${effectiveTotal} 项已验收完成（100%）`
            : `All ${effectiveTotal} items accepted (100%)`;
    }

    const activeWaveIndex = waves.findIndex(w => w.status === 'attention' || w.status === 'active' || w.status === 'failed');
    const waveLabel = waves.length > 1 && activeWaveIndex >= 0
        ? (zh ? `第 ${activeWaveIndex + 1}/${waves.length} 阶段` : `Wave ${activeWaveIndex + 1}/${waves.length}`)
        : '';

    const parts: string[] = [];
    if (waveLabel) parts.push(waveLabel);
    parts.push(zh
        ? `已完成 ${buckets.completed}/${effectiveTotal}（${completionPercent}%）`
        : `${buckets.completed}/${effectiveTotal} accepted (${completionPercent}%)`);
    if (buckets.attention > 0) {
        parts.push(zh ? `${buckets.attention} 项需关注` : `${buckets.attention} need attention`);
    }
    if (buckets.in_progress > 0) {
        parts.push(zh ? `${buckets.in_progress} 项执行中` : `${buckets.in_progress} running`);
    }
    if (buckets.failed > 0) {
        parts.push(zh ? `${buckets.failed} 项异常` : `${buckets.failed} failed/canceled`);
    }
    if (buckets.attention === 0 && buckets.in_progress === 0 && buckets.failed === 0 && buckets.pending > 0) {
        parts.push(zh ? `${buckets.pending} 项待推进` : `${buckets.pending} pending`);
    }
    return parts.join(' · ');
}

/** Deterministic bilingual one-line copy for a milestone entry. */
export function formatMilestoneText(milestone: AcpTodoMilestone, lang: GlossaryLanguage = 'zh-CN'): string {
    const zh = lang === 'zh-CN';
    switch (milestone.kind) {
        case 'todo_accepted':
            return zh ? `已完成验收「${milestone.title}」` : `Accepted "${milestone.title}"`;
        case 'todo_failed':
            return zh ? `任务失败「${milestone.title}」` : `Failed "${milestone.title}"`;
        case 'todo_canceled':
            return zh ? `任务已取消「${milestone.title}」` : `Canceled "${milestone.title}"`;
        case 'todo_superseded':
            return zh ? `已替代旧项「${milestone.title}」` : `Superseded "${milestone.title}"`;
        case 'review_accepted':
            return zh ? `复审通过「${milestone.title}」` : `Review accepted "${milestone.title}"`;
        case 'review_changes_requested':
            return zh ? `复审退回修改「${milestone.title}」` : `Changes requested for "${milestone.title}"`;
        case 'step_passed':
            return zh
                ? `步骤通过「${milestone.stepTitle ?? milestone.title}」`
                : `Step passed "${milestone.stepTitle ?? milestone.title}"`;
        case 'step_blocked': {
            const reason = milestone.blockedReason ? blockedReasonLabel(milestone.blockedReason, lang) : '';
            return zh
                ? `步骤阻塞「${milestone.stepTitle ?? milestone.title}」${reason ? `（${reason}）` : ''}`
                : `Step blocked "${milestone.stepTitle ?? milestone.title}"${reason ? ` (${reason})` : ''}`;
        }
        case 'step_awaiting_approval':
            return zh
                ? `等待人工放行「${milestone.stepTitle ?? milestone.title}」`
                : `Awaiting approval "${milestone.stepTitle ?? milestone.title}"`;
        case 'wave_settled':
            return zh ? `波次「${milestone.title}」全部终态结算` : `Wave "${milestone.title}" settled`;
        default:
            return milestone.title;
    }
}

/** Map a progress bucket to the closest lifecycle filter so legend clicks filter the view cleanly. */
export function lifecycleForProgressBucket(bucket: ProgressSegmentBucket): AcpTodoLifecycle | 'all' {
    switch (bucket) {
        case 'completed':
        case 'failed':
            return 'terminal';
        case 'in_progress':
            return 'active';
        case 'attention':
            return 'blocked_human';
        case 'pending':
            return 'parked_waiting';
        default:
            return 'all';
    }
}

// ---------------------------------------------------------------------------------------------
// Trace projection (`summary.traceProjection`) and per-Todo trace statistics (`traceStats`).
// Every number comes straight from the gateway projection — the page only formats it, never
// recomputes or fabricates a value.
// ---------------------------------------------------------------------------------------------

export interface TodoTraceProjectionMetric {
    key: 'activeChains' | 'gateCoverage' | 'rework' | 'remaining';
    label: string;
    value: string;
}

export interface TodoTraceBadge {
    key: 'duration' | 'gates' | 'attempts';
    label: string;
    value: string;
}

/**
 * True when a Todo's traceStats really carries execution facts. The backend zero shape
 * (`attemptCount: 0`, `durationMs: null`, `gateTotal: 0`) has nothing to show, so no badge row
 * is rendered for a never-dispatched Todo.
 */
export function hasTodoTraceStats(stats: AcpTodoTraceStats | null | undefined): stats is AcpTodoTraceStats {
    return Boolean(stats && (stats.attemptCount > 0 || stats.gateTotal > 0 || stats.durationMs !== null));
}

/** Compact duration text used inside a traceStats badge, e.g. "1.2 秒" / "3 分 20 秒". */
export function formatTodoTraceDuration(durationMs: number | null | undefined, lang: GlossaryLanguage = 'zh-CN'): string {
    if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return '—';
    const zh = lang === 'zh-CN';
    const ms = Math.max(0, Math.round(durationMs));
    if (ms < 1000) return zh ? `${ms} 毫秒` : `${ms} ms`;
    const seconds = ms / 1000;
    if (seconds < 60) {
        const text = seconds < 10 ? seconds.toFixed(1) : String(Math.round(seconds));
        return zh ? `${text} 秒` : `${text} s`;
    }
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    if (minutes < 60) return zh ? `${minutes} 分 ${rest} 秒` : `${minutes} min ${rest} s`;
    const hours = Math.floor(minutes / 60);
    return zh ? `${hours} 小时 ${minutes % 60} 分` : `${hours} h ${minutes % 60} min`;
}

/** Format the deterministic remaining-time band as the value next to "预计剩余": "~12 分". */
export function formatTodoTraceRemaining(estimate: AcpTodoTraceEstimate, lang: GlossaryLanguage = 'zh-CN'): string {
    const zh = lang === 'zh-CN';
    if (estimate.medianMs < 60_000) return zh ? '不足 1 分' : '<1 min';
    const minutes = Math.max(1, Math.round(estimate.medianMs / 60_000));
    if (minutes < 60) return zh ? `~${minutes} 分` : `~${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return zh ? `~${hours} 小时 ${rest} 分` : `~${hours} h ${rest} min`;
}

/**
 * The scoped trace projection metrics shown at the top of the todos view. gate coverage appears
 * only when a gate exists (`gateTotal > 0`), rework only when non-zero, and the remaining-time
 * estimate only when the backend produced one — a missing estimate is never invented here.
 */
export function todoTraceProjectionMetrics(
    projection: AcpTodoTraceProjection | null | undefined,
    lang: GlossaryLanguage = 'zh-CN',
): TodoTraceProjectionMetric[] {
    if (!projection) return [];
    const zh = lang === 'zh-CN';
    const metrics: TodoTraceProjectionMetric[] = [
        { key: 'activeChains', label: zh ? '活跃链路' : 'Active chains', value: String(projection.activeChains) },
    ];
    if (projection.gateTotal > 0) {
        metrics.push({ key: 'gateCoverage', label: zh ? '门禁' : 'Gates', value: `${projection.gatePassed}/${projection.gateTotal}` });
    }
    if (projection.reworkCount > 0) {
        metrics.push({ key: 'rework', label: zh ? '返工' : 'Rework', value: String(projection.reworkCount) });
    }
    if (projection.estimatedRemainingMs) {
        metrics.push({
            key: 'remaining',
            label: zh ? '预计剩余' : 'Est. remaining',
            value: formatTodoTraceRemaining(projection.estimatedRemainingMs, lang),
        });
    }
    return metrics;
}

/** Compact per-Todo traceStats badges: duration / gate coverage / rounds, each only when measured. */
export function todoTraceBadges(
    stats: AcpTodoTraceStats | null | undefined,
    lang: GlossaryLanguage = 'zh-CN',
): TodoTraceBadge[] {
    if (!hasTodoTraceStats(stats)) return [];
    const zh = lang === 'zh-CN';
    const badges: TodoTraceBadge[] = [];
    if (stats.durationMs !== null) {
        badges.push({ key: 'duration', label: zh ? '耗时' : 'Time', value: formatTodoTraceDuration(stats.durationMs, lang) });
    }
    if (stats.gateTotal > 0) {
        badges.push({ key: 'gates', label: zh ? '门禁' : 'Gates', value: `${stats.gatePassed}/${stats.gateTotal}` });
    }
    if (stats.attemptCount > 0) {
        badges.push({ key: 'attempts', label: zh ? '轮次' : 'Rounds', value: String(stats.attemptCount) });
    }
    return badges;
}

/**
 * Read-only hash for the "轨迹 →" link: the telemetry module with the owning session and the
 * Todo's latest trace identity. Pure string work so the tests assert it without a DOM; `main.tsx`
 * reads the same two query names back with `telemetryFocusFromHash` in `routing.ts`.
 */
export function todoTraceHref(originSessionId: string, stats: AcpTodoTraceStats | null | undefined): string | undefined {
    const traceId = stats?.latestTraceId ?? stats?.latestJobId ?? null;
    if (!traceId) return undefined;
    return `#acp/telemetry?session=${encodeURIComponent(originSessionId)}&trace=${encodeURIComponent(traceId)}`;
}
