/**
 * Read-only execution projections shared by the ledger, gateway and Async Todo facts.
 *
 * Gateway may supply `ExecutionProjectionHints` for fields that live in gateway wrapper state
 * (`awaitingOptions`, `optionCatalog`). The ledger never persists a second copy of that catalog.
 */
import type {
  ExecutionStatus, LedgerAttempt, LedgerJob, SubmissionStatus,
} from './ledger.js';

export interface ExecutionProjectionHints {
  /** When true and the current attempt is in an options-pause shape, project `awaitingOptions`. */
  awaitingOptions?: boolean;
  /** Optional formatted option catalog (gateway-owned); passed through when awaiting. */
  optionSelection?: unknown;
}

export interface ExecutionProjectionFields {
  submissionStatus?: SubmissionStatus;
  unresolvedAttemptIds: string[];
  awaitingOptions?: true;
  optionSelection?: unknown;
}

export interface JobAttemptByClientRequestId {
  jobId: string;
  attemptId: string;
  executionStatus: ExecutionStatus;
  submissionStatus: SubmissionStatus;
  awaitingOptions?: true;
}

/** True when the attempt carries any durable remote run identity. */
export function attemptHasRemoteRunRef(attempt: Pick<LedgerAttempt, 'backendRunRef'>): boolean {
  const ref = attempt.backendRunRef;
  return Boolean(ref && [ref.taskId, ref.flowRunId, ref.runId].some(value => typeof value === 'string' && value.trim()));
}

/**
 * After folding step statuses, never report `working` while the current attempt is still
 * `submission_unknown` / `unknown` (step may still be `running` waiting for dispatch acceptance).
 */
export function adjustFoldedExecutionStatus(
  folded: ExecutionStatus,
  current: Pick<LedgerAttempt, 'submissionStatus' | 'executionStatus'> | undefined,
): ExecutionStatus {
  if (!current) return folded;
  const unresolved = current.submissionStatus === 'submission_unknown' || current.executionStatus === 'unknown';
  if (!unresolved) return folded;
  if (folded === 'working') return 'input_required';
  if (current.executionStatus === 'unknown' && folded === 'submitted') return 'unknown';
  if (current.executionStatus === 'input_required') return 'input_required';
  return folded;
}

export function deriveAwaitingOptions(
  job: Pick<LedgerJob, 'executionStatus' | 'unresolvedAttemptIds'>,
  current: Pick<LedgerAttempt, 'submissionStatus' | 'executionStatus' | 'backendRunRef'> | undefined,
  hints?: ExecutionProjectionHints,
): { awaitingOptions?: true; optionSelection?: unknown } {
  if (!current) return {};
  if (hints?.awaitingOptions === false) return {};
  const pausedShape = current.executionStatus === 'input_required'
    || (current.submissionStatus === 'submission_unknown' && !attemptHasRemoteRunRef(current));
  if (hints?.awaitingOptions === true && pausedShape) {
    return {
      awaitingOptions: true,
      ...(hints.optionSelection !== undefined ? { optionSelection: hints.optionSelection } : {}),
    };
  }
  if (current.executionStatus === 'input_required' && current.submissionStatus === 'accepted') {
    return {
      awaitingOptions: true,
      ...(hints?.optionSelection !== undefined ? { optionSelection: hints.optionSelection } : {}),
    };
  }
  if (current.submissionStatus === 'submission_unknown' && !attemptHasRemoteRunRef(current)
    && (job.executionStatus === 'input_required' || job.executionStatus === 'unknown')) {
    return { awaitingOptions: true };
  }
  return {};
}

export function projectExecutionFields(
  job: Pick<LedgerJob, 'executionStatus' | 'unresolvedAttemptIds' | 'jobId'>,
  current: LedgerAttempt | undefined,
  hints?: ExecutionProjectionHints,
): ExecutionProjectionFields {
  const awaiting = deriveAwaitingOptions(job, current, hints);
  return {
    ...(current ? { submissionStatus: current.submissionStatus } : {}),
    unresolvedAttemptIds: [...job.unresolvedAttemptIds],
    ...awaiting,
  };
}

export function canConvergeAwaitingOptionsSubmissionUnknown(
  attempt: Pick<LedgerAttempt, 'submissionStatus' | 'backendRunRef'>,
): boolean {
  return attempt.submissionStatus === 'submission_unknown' && !attemptHasRemoteRunRef(attempt);
}

/** Reset a no-remote-ref option-pause timeout back to a resumable prepared round (same attempt id). */
export function resetAwaitingOptionsUnknownAttempt(attempt: LedgerAttempt, note = '[converged: awaiting-options]'): void {
  attempt.submissionStatus = 'prepared';
  attempt.executionStatus = 'input_required';
  attempt.stale = false;
  const previous = attempt.diagnostic?.trim();
  attempt.diagnostic = previous ? `${previous} ${note}` : note;
  delete attempt.backendRunRef;
}
