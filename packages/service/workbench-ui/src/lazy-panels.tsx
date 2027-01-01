import type { AcpTaskDetail, AcpWorkflowNode } from './types';
import type { ArtifactRef } from './Preview';
import { LazyView, preload, preloadProps } from './LazyView';

const loadPreview = () => import('./Preview');
const loadTicket = () => import('./TicketPanel');
/** PR-D: the read-only Async Todo tab. It is its own chunk, exactly like the other top-level modules. */
const loadTodos = () => import('./TodosModule');
const loadPm = () => import('./PmModule');

export const preloadTodos = () => preload('module:todos', loadTodos);
export const todosHover = preloadProps('module:todos', loadTodos);
export const preloadPm = () => preload('module:pm', loadPm);

export const preloadPreview = () => preload('preview', loadPreview);
export const preloadTicket = () => preload('ticket-panel', loadTicket);
export const previewHover = preloadProps('preview', loadPreview);
export const ticketHover = preloadProps('ticket-panel', loadTicket);

export function LazyMd(props: { source: string; class?: string; onOpenFile?: (path: string) => void }) {
    return (
        <LazyView cacheKey="preview" load={loadPreview} lines={3}>
            {mod => <mod.Md source={props.source} class={props.class} onOpenFile={props.onOpenFile} />}
        </LazyView>
    );
}

export function LazyArtifactItem(props: {
    jobId: string;
    artifact: ArtifactRef;
    active?: boolean;
    onPreview: (artifact: ArtifactRef) => void;
}) {
    return (
        <LazyView cacheKey="preview" load={loadPreview} lines={1}>
            {mod => <mod.ArtifactItem {...props} />}
        </LazyView>
    );
}

export function LazyArtifactDrawer(props: { jobId: string; artifact: ArtifactRef; onClose: () => void }) {
    return (
        <LazyView cacheKey="preview" load={loadPreview} lines={6}>
            {mod => <mod.ArtifactDrawer {...props} />}
        </LazyView>
    );
}

export function LazyReportPreview(props: { markdown: string; path?: string }) {
    return (
        <LazyView cacheKey="preview" load={loadPreview} lines={6}>
            {mod => <mod.ReportPreview {...props} />}
        </LazyView>
    );
}

export function LazyTaskChat(props: { jobId: string; onOpenFile?: (path: string) => void }) {
    return (
        <LazyView cacheKey="preview" load={loadPreview} lines={8}>
            {mod => <mod.TaskChat {...props} />}
        </LazyView>
    );
}

export function LazyTicketPanel(props: { detail: AcpTaskDetail; onChanged: () => void }) {
    return (
        <LazyView cacheKey="ticket-panel" load={loadTicket} lines={6}>
            {mod => <mod.TicketPanel {...props} />}
        </LazyView>
    );
}

export function LazyMicroDag(props: { nodes: AcpWorkflowNode[] }) {
    return (
        <LazyView cacheKey="ticket-panel" load={loadTicket} lines={4}>
            {mod => <mod.MicroDag {...props} />}
        </LazyView>
    );
}

/**
 * PR-D: the `#acp/todos` pane. It loads on first open like every other module chunk, and its typed
 * props are declared here so the shell cannot pass a write callback it does not have.
 */
export function LazyTodosModule(props: { refreshKey?: number; focusSessionId?: string; isEmbedTrajectory?: boolean }) {
    return (
        <LazyView cacheKey="module:todos" load={loadTodos} lines={8}>
            {mod => <mod.TodosModule refreshKey={props.refreshKey} focusSessionId={props.focusSessionId} isEmbedTrajectory={props.isEmbedTrajectory} />}
        </LazyView>
    );
}

export function LazyPmModule(props: { refreshKey?: number; onOpenTask?: (jobId: string) => void }) {
    return (
        <LazyView cacheKey="module:pm" load={loadPm} lines={8}>
            {mod => <mod.PmModule refreshKey={props.refreshKey} onOpenTask={props.onOpenTask} />}
        </LazyView>
    );
}
