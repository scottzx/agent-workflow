/**
 * One thing. A case owns its tasks, its handoffs, its shared artifact space, its receipts and its facts.
 * The ledger keeps the record. Nothing here dispatches work, judges a result or accepts a handoff.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { JobLedger, LedgerActor, LedgerJob } from './ledger.js';
import { caseExternalRefSchema, caseMandateEnvelopeSchema, createCaseGraph, DEFAULT_MAX_CYCLES, type CaseExternalRef, type CaseGraphState, type CaseMandateEnvelope } from './case-dag.js';

export interface CaseRecord {
  caseId: string;
  originSessionId: string;
  /** What this thing is for, in the owner's words. */
  goal: string;
  title?: string;
  createdAt: string;
  /** Absent on a compatibility projection of an older job that only carried a case id. */
  createdBy?: LedgerActor;
  updatedAt: string;
  /** True when the record is projected from older jobs instead of opened through case_open. */
  legacy?: boolean;
  /** Optional alignment with an external ticket/mandate; never grants authority by itself. */
  externalRef?: CaseExternalRef;
  /** Explicit authority envelope for automatic routing. */
  mandateEnvelope?: CaseMandateEnvelope;
  /** Immutable-node runtime DAG; absent on cases opened before the runtime DAG existed. */
  graph?: CaseGraphState;
}

export class CaseError extends Error {
  constructor(readonly code: 'not_found' | 'conflict' | 'invalid', message: string) {
    super(message);
    this.name = 'CaseError';
  }
}

const id = z.string().trim().min(1).max(512);
export const caseActorSchema = z.object({ kind: z.enum(['person', 'coach']), id: id.optional(),
  agent: z.string().trim().min(1).max(512).optional(), sessionId: z.string().trim().min(1).max(512).optional() }).strict();
export const caseOpenSchema = z.object({ originSessionId: id, caseId: id.optional(),
  goal: z.string().trim().min(1).max(4000), title: z.string().trim().min(1).max(200).optional(),
  externalRef: caseExternalRefSchema.optional(), mandateEnvelope: caseMandateEnvelopeSchema.optional(),
  createdBy: caseActorSchema.optional() }).strict();

/** The ledger keys cases by origin and id together; the page never shows one origin's case to another. */
export const caseKey = (originSessionId: string, caseId: string): string => `${originSessionId}\u0000${caseId}`;

/**
 * Open a case. The id is chosen by the caller or minted here; a repeated id with the same goal returns the
 * same case instead of a second one.
 */
export function openCase(ledger: JobLedger, raw: unknown): CaseRecord {
  const input = caseOpenSchema.parse(raw);
  const caseId = input.caseId ?? `case-${randomUUID()}`;
  const existing = ledger.findCase(input.originSessionId, caseId);
  if (existing) {
    if (existing.goal !== input.goal) throw new CaseError('conflict', 'This case already exists with another goal');
    // Reopen is idempotent, but an authority envelope may never be silently replaced or weakened.
    if (input.mandateEnvelope && !isDeepStrictEqual(existing.mandateEnvelope, input.mandateEnvelope)) {
      throw new CaseError('conflict', 'This case already exists with another mandateEnvelope');
    }
    return existing;
  }
  const now = new Date().toISOString();
  return ledger.commitCase({ caseId, originSessionId: input.originSessionId, goal: input.goal,
    ...(input.title ? { title: input.title } : {}), createdAt: now, updatedAt: now,
    ...(input.externalRef ? { externalRef: input.externalRef } : {}),
    ...(input.mandateEnvelope ? { mandateEnvelope: input.mandateEnvelope } : {}),
    graph: createCaseGraph(now, input.mandateEnvelope?.maxCycles ?? DEFAULT_MAX_CYCLES),
    ...(input.createdBy ? { createdBy: input.createdBy } : {}) });
}

/** The opened case, or a compatibility projection of an older job that only carried a case id. */
export function projectCase(ledger: JobLedger, originSessionId: string, caseId: string): CaseRecord | undefined {
  const record = ledger.findCase(originSessionId, caseId);
  if (record) return record;
  // Read the live hot state directly (no whole-ledger clone); only raw string fields are copied out.
  let oldest: { title?: string; createdAt: string | null; updatedAt: string } | undefined;
  for (const job of Object.values(ledger.readonlyState().jobs)) {
    if (job.originSessionId !== originSessionId || job.caseId !== caseId) continue;
    if (!oldest || (job.createdAt ?? '') < (oldest.createdAt ?? '')) oldest = job;
  }
  if (!oldest) return undefined;
  return { caseId, originSessionId, goal: oldest.title ?? '', createdAt: oldest.createdAt ?? new Date(0).toISOString(),
    updatedAt: oldest.updatedAt, legacy: true };
}

/** A case must exist before a convention, a shared space or a task may name it. */
export function requireCase(ledger: JobLedger, originSessionId: string, caseId: string): CaseRecord {
  const record = projectCase(ledger, originSessionId, caseId);
  if (!record) throw new CaseError('not_found', 'No such case; open it first');
  return record;
}

/** Every case this origin owns, opened ones first and compatibility projections last. */
export function listCases(ledger: JobLedger, originSessionId?: string): CaseRecord[] {
  const opened = ledger.casesFor(originSessionId);
  const openedKeys = new Set(opened.map(item => caseKey(item.originSessionId, item.caseId)));
  // One linear pass over the live jobs: keep only the oldest job for each (origin, case) that is not
  // already an opened case. This removes the old O(N²) `opened.some(...)` scan and the per-legacy-case
  // rescan of the whole jobs map that `projectCase()` used to trigger.
  const oldestByKey = new Map<string, LedgerJob>();
  for (const job of Object.values(ledger.readonlyState().jobs)) {
    if (!job.caseId || (originSessionId && job.originSessionId !== originSessionId)) continue;
    const key = caseKey(job.originSessionId, job.caseId);
    if (openedKeys.has(key)) continue;
    const current = oldestByKey.get(key);
    if (!current || (job.createdAt ?? '') < (current.createdAt ?? '')) oldestByKey.set(key, job);
  }
  const projected: CaseRecord[] = [];
  for (const job of oldestByKey.values()) {
    projected.push({ caseId: job.caseId!, originSessionId: job.originSessionId, goal: job.title ?? '',
      createdAt: job.createdAt ?? new Date(0).toISOString(), updatedAt: job.updatedAt, legacy: true });
  }
  return [...opened, ...projected]
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}
