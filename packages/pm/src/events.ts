/**
 * PmEvent types and pure in-memory listener hub (Phase 2 notification hook).
 *
 * MVP attaches no external notification listeners; events are persisted in
 * `pm_events` and emitted in-memory after transaction commit.
 */
import type { AuthorKind } from './schema.js';

export type PmEventType =
  | 'pm.scope.registered'
  | 'pm.scope.updated'
  | 'pm.scope.archived'
  | 'pm.issue.created'
  | 'pm.issue.updated'
  | 'pm.issue.commented'
  | 'pm.issue.closed'
  | 'pm.issue.reopened'
  | 'pm.pr.opened'
  | 'pm.pr.updated'
  | 'pm.pr.commented'
  | 'pm.pr.reviewed'
  | 'pm.pr.merged'
  | 'pm.pr.closed';

export interface PmEvent {
  eventId: number;
  eventType: PmEventType;
  scopeRoot: string;
  targetType: 'scope' | 'issue' | 'pr' | 'comment';
  targetId: string;
  actorKind: AuthorKind;
  actorId: string;
  summary: string;
  filePath?: string;
  createdAt: string;
}

export type PmEventListener = (event: PmEvent) => void;

export class PmEventEmitter {
  private readonly listeners = new Set<PmEventListener>();

  on(listener: PmEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: PmEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Phase 2 listeners must never break a committed domain write.
      }
    }
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  clear(): void {
    this.listeners.clear();
  }
}
