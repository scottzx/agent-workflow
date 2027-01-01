/**
 * End-to-end tests for the SQLite storage foundation: incremental JSON -> SQLite import, verification,
 * and a lossless export back to JSON. The large synthetic fixture exercises hot + cold ledger records,
 * idempotency keys (including PR #72's `gateway-archived-requests.json`), gateway wrapper state, and the
 * session-delivery FIFO tables, then asserts the exported JSON equals the source field-for-field.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateJsonStateToSqlite, verifySqliteState, exportSqliteToJson, hasNonEmptyWal, assertTempWalTruncated } from '../src/a2a/sqlite-migration.js';
import { openGatewaySqlite } from '../src/a2a/sqlite-db.js';
import { applyGatewaySqliteSchema } from '../src/a2a/sqlite-schema.js';

const iso = (ms: number): string => new Date(ms).toISOString();
const requestKey = (sourceId: string, origin: string, operation: string, clientRequestId: string): string =>
  JSON.stringify([sourceId, origin, operation, clientRequestId]);
const readJson = (file: string): any => JSON.parse(readFileSync(file, 'utf8'));

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------------------------
// Fixture builder
// ---------------------------------------------------------------------------------------------

interface LedgerBundle {
  jobs: Record<string, any>;
  attempts: Record<string, any>;
  requests: Record<string, any>;
  events: any[];
}

function buildLedgerHalf(prefix: 'hot' | 'cold', count: number, sourceId: string, sequenceStart: number, baseMs: number): LedgerBundle {
  const jobs: Record<string, any> = {};
  const attempts: Record<string, any> = {};
  const requests: Record<string, any> = {};
  const events: any[] = [];
  let sequence = sequenceStart;
  for (let i = 0; i < count; i++) {
    const jobId = `job-${prefix}-${i}`;
    const attemptId = `att-${prefix}-${i}`;
    const origin = `session-${i % 7}`;
    const completed = i % 10 === 0;
    const createdAt = i % 9 === 0 ? null : iso(baseMs + i * 1000);
    const job: Record<string, any> = {
      sourceId, jobId, originSessionId: origin, accessScopeRef: origin, originKind: i % 3 === 0 ? 'legacy' : 'session',
      originRef: origin, targetId: `target-${i % 3}`, currentAttemptId: attemptId,
      executionStatus: completed ? 'completed' : (i % 5 === 0 ? 'working' : 'submitted'),
      inFlightAttemptIds: completed ? [] : [attemptId], unresolvedAttemptIds: [],
      jobVersion: i + 1, createdAt, updatedAt: iso(baseMs + i * 1000 + 500), provenance: i % 3 === 0 ? 'legacy' : 'native',
      ...(i % 4 === 0 ? { title: `Task ${prefix} ${i}` } : {}),
      ...(i % 6 === 0 ? { roleId: `role-${i % 5}` } : {}),
      ...(i % 8 === 0 ? { caseId: `case-${i % 3}` } : {}),
      ...(i % 11 === 0 ? { parentJobRef: { sourceId, jobId: `job-${prefix}-${Math.max(0, i - 1)}` }, parentAttemptId: `att-${prefix}-${Math.max(0, i - 1)}` } : {}),
      ...(i % 13 === 0 ? { initiatedBy: { kind: 'coach', agent: 'lead', sessionId: origin } } : {}),
    };
    jobs[jobId] = job;
    const attempt: Record<string, any> = {
      attemptId, jobId, operation: 'submit', clientRequestId: `client-${prefix}-${i}`, requestDigest: `digest-${prefix}-${i}`,
      targetId: `target-${i % 3}`, targetConfigVersion: i, provider: 'a2a',
      targetSnapshot: { targetId: `target-${i % 3}`, provider: 'a2a', cwd: `/work/${i}`, nested: { depth: i, list: [i, i + 1] } },
      input: i % 7 === 0 ? null : { prompt: `do ${prefix} ${i}`, nested: { a: i, b: [1, 2, 3] } },
      submissionStatus: 'accepted', executionStatus: completed ? 'completed' : 'working', providerState: `PS-${i}`,
      phase: `phase-${i % 4}`, stale: i % 8 === 0, createdAt, updatedAt: iso(baseMs + i * 1000 + 500), checkedAt: iso(baseMs + i * 1000 + 600),
      ...(i % 15 === 0 ? { cancellationRequestedAt: iso(baseMs + i * 1000 + 700) } : {}),
      ...(i % 17 === 0 ? { unwatched: { at: iso(baseMs + i * 1000 + 800), reason: 'caller timed out' } } : {}),
      ...(i % 5 === 0 ? { routing: { selected: { provider: 'group', model: 'deepseek-v4.1', deliveryMode: 'artifacts', family: 'deepseek' }, fallbacks: [{ from: 'a', to: 'b', trigger: 'quota', elapsedMs: 42 }], elapsedMs: 100 } } : {}),
      ...(i % 14 === 0 ? { error: { category: 'backend', message: 'boom', retryable: true } } : {}),
    };
    if (completed) {
      const result = {
        attemptId, resultSummary: `done ${prefix} ${i}`, artifactLinks: [{ artifactId: `art-${i}`, parts: [{ text: 'x' }] }],
        resultArtifacts: [{ digest: `sha-${i}`, size: i }], resultAvailable: true, observedAt: iso(baseMs + i * 1000 + 900),
        resultDigest: `rd-${prefix}-${i}`, resultRevision: `result-1`, structuredResultRef: { kind: 'ref', index: i },
      };
      attempt.result = result;
      attempt.resultHistory = [result, { ...result, resultRevision: 'result-0', resultDigest: `rd0-${prefix}-${i}` }];
    }
    attempts[attemptId] = attempt;
    requests[requestKey(sourceId, origin, 'submit', `client-${prefix}-${i}`)] = { digest: `digest-${prefix}-${i}`, jobId, attemptId };
    for (let k = 0; k < 10; k++) {
      events.push({
        eventId: `evt-${prefix}-${i}-${k}`, sourceId, sequence: sequence++, jobId, attemptId,
        jobVersion: i + 1, type: k === 0 ? 'job.created' : 'attempt.state_changed',
        observedAt: iso(baseMs + i * 1000 + k * 10), ...(k % 2 === 0 ? { data: { k, at: iso(baseMs + i * 1000 + k) } } : {}),
      });
    }
  }
  return { jobs, attempts, requests, events };
}

function buildBigFixture(): { gateway: any; archive: any; archivedRequests: any; session: any } {
  const sourceId = 'src-main';
  const HOT = 260, COLD = 260;
  const coldEventCount = COLD * 10;
  const hot = buildLedgerHalf('hot', HOT, sourceId, coldEventCount + 1, Date.parse('2026-11-01T00:00:00.000Z'));
  const cold = buildLedgerHalf('cold', COLD, sourceId, 1, Date.parse('2026-09-01T00:00:00.000Z'));

  // Extra ledger collections that only live hot (never archived).
  const acceptances: Record<string, any[]> = {
    'job-hot-0': [{
      attemptId: 'att-hot-0', resultRevision: 'result-1', resultDigest: 'rd-hot-0', reviewStatus: 'accepted',
      note: 'looks good', recordedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')), decidedBy: { kind: 'person', id: 'scott' },
    }],
    'job-hot-10': [{
      attemptId: 'att-hot-10', resultRevision: 'result-1', resultDigest: 'rd-hot-10', reviewStatus: 'changes_requested',
      recordedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')),
    }, {
      attemptId: 'att-hot-10', resultRevision: 'result-1', resultDigest: 'rd-hot-10', reviewStatus: 'accepted',
      note: 'ok now', recordedAt: iso(Date.parse('2026-11-03T00:00:00.000Z')),
    }],
  };
  const tickets: Record<string, any> = {
    'job-hot-20': { status: 'closed', items: [{ id: 'P1-1', state: 'done', note: 'fixed' }], rounds: 2 },
    'job-hot-30': { status: 'in_revision', items: [{ id: 'Q1-1', state: 'open' }], rounds: 1 },
  };
  const handoffs = [{
    handoffId: 'handoff-1', caseId: 'case-0', fromJobId: 'job-hot-0', fromAttemptId: 'att-hot-0', toTargetId: 'target-1',
    purpose: 'make', artifactRevision: 'result-1', artifactDigest: 'rd-hot-0', reason: 'hand over', status: 'accepted',
    clientRequestId: 'hf-client-1', conventionId: 'conv-1', decidedBy: { kind: 'coach', agent: 'lead', sessionId: 'session-0' },
    note: 'go', snapshots: [{ digest: 'sha-0', name: 'file.txt', size: 12, mediaType: 'text/plain', storedPath: 'snap/0', frozenAt: iso(Date.parse('2026-11-02T00:00:00.000Z')) }],
    createdAt: iso(Date.parse('2026-11-02T00:00:00.000Z')), updatedAt: iso(Date.parse('2026-11-03T00:00:00.000Z')),
  }];
  const conventions = [{
    conventionId: 'conv-1', originSessionId: 'session-0', caseId: 'case-0', fromPurpose: 'research', fromTargetId: 'target-0',
    toTargetId: 'target-1', toPurpose: 'make', when: 'acceptance_accepted', requireHuman: false,
    condition: { metric: 'score', operator: 'gte', value: 0.8 }, clientRequestId: 'conv-client-1', recordedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')),
  }];
  const artifactSpaces = [{ originSessionId: 'session-0', caseId: 'case-0', root: '/shared/case-0', recordedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')) }];
  const cases: Record<string, any> = {
    ['session-0\u0000case-0']: {
      caseId: 'case-0', originSessionId: 'session-0', goal: 'ship the thing', title: 'Thing', createdAt: iso(Date.parse('2026-11-01T00:00:00.000Z')),
      createdBy: { kind: 'person', id: 'scott' }, updatedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')),
    },
  };
  const receipts = [{
    receiptId: 'receipt-1', caseId: 'case-0', originSessionId: 'session-0', channel: 'wechat', remoteId: 'remote-1',
    artifactDigest: 'sha-0', artifactRevision: 'result-1', jobId: 'job-hot-0', attemptId: 'att-hot-0', url: 'https://example.com/x',
    publishedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')), recordedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')),
    recordedBy: { kind: 'application', id: 'pub' },
  }];
  const facts = [{
    factId: 'fact-1', caseId: 'case-0', originSessionId: 'session-0', metric: 'views', value: 100, unit: 'count',
    source: 'wechat', observedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')), recordedAt: iso(Date.parse('2026-11-02T00:00:00.000Z')),
  }];

  const hotEventCount = hot.events.length;

  const gatewayJobs = Array.from({ length: 20 }, (_, i) => ({
    remote: `remote-${i % 2}`, remoteEndpoint: `http://127.0.0.1:${4000 + i}`, originSessionId: `session-${i % 7}`,
    taskId: `task-hot-${i}`, contextId: `ctx-hot-${i}`, cwd: `/work/${i}`, agentPreset: 'standard', title: `Hot task ${i}`,
    notificationTarget: 'nt-1', task: { id: `task-hot-${i}`, contextId: `ctx-hot-${i}`, status: { state: 'TASK_STATE_WORKING', timestamp: iso(Date.parse('2026-11-05T00:00:00.000Z')) }, history: [{ messageId: `m-${i}`, role: 'ROLE_USER', parts: [{ text: 'hi' }] }], artifacts: [] },
    checkedAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), stale: false, ledgerJobId: `job-hot-${i}`, attemptId: `att-hot-${i}`,
    sessionId: `session-${i % 7}`, lifecycle: { mode: 'persistent', idleTtlSeconds: 600 },
    deliveryMode: 'artifacts', routing: { selected: { provider: 'p', model: 'm' }, fallbacks: [], elapsedMs: 1 },
  }));
  const hotNotices = Array.from({ length: 12 }, (_, i) => ({
    notice: { noticeId: `notice-hot-${i}`, originSessionId: `session-${i % 7}`, taskId: `task-hot-${i}`, createdAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), kind: 'completed', summary: `done ${i}` },
    target: 'nt-1', acknowledged: i % 2 === 0, delivered: false, sessionDeliveryId: `sd-${i}`,
  }));
  const hotExecutionNotices = Array.from({ length: 5 }, (_, i) => ({
    noticeId: `exec-notice-${i}`, messageId: `em-${i}`, originSessionId: `session-${i % 7}`, jobId: `job-hot-${i}`, attemptId: `att-hot-${i}`,
    executionStatus: 'completed', resultSummary: `r ${i}`, artifactLinks: [{ artifactId: `a-${i}` }], createdAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), text: `body ${i}`,
    ...(i % 2 === 0 ? { processedAt: iso(Date.parse('2026-11-06T00:00:00.000Z')) } : {}),
  }));
  const hotProcessRequests = Array.from({ length: 6 }, (_, i) => ({
    requestId: `pr-${i}`, jobId: `job-hot-${i}`, attemptId: `att-hot-${i}`, sessionId: `session-${i % 7}`, kind: 'question',
    questions: [{ id: 'q1', text: 'which?', options: ['a', 'b'] }], status: i % 2 === 0 ? 'pending' : 'answered',
    createdAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), deadlineAt: iso(Date.parse('2026-11-05T01:00:00.000Z')), updatedAt: iso(Date.parse('2026-11-05T00:30:00.000Z')),
    ...(i % 2 === 0 ? {} : { answer: { outcome: 'accepted', at: iso(Date.parse('2026-11-05T00:40:00.000Z')), answers: { q1: 'a' } } }),
  }));
  const hotCancellations = {
    'job-hot-5': { jobId: 'job-hot-5', attemptId: 'att-hot-5', originSessionId: 'session-5', cascade: true, reason: 'stop', requestedAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), status: 'completed', targets: [{ jobId: 'job-hot-5', attemptId: 'att-hot-5', executionStatus: 'canceled', submissionStatus: 'accepted' }], diagnostics: ['ok'] },
  };
  const hotPptRuns = {
    'att-hot-40': { version: 1, sourceId, jobId: 'job-hot-40', attemptId: 'att-hot-40', originSessionId: 'session-40', input: { brief: 'deck' }, policy: { maxRounds: 2 }, jobDirectory: '/jobs/40', contractPath: '/jobs/40/contract.json', createdAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), updatedAt: iso(Date.parse('2026-11-05T00:10:00.000Z')), executionStatus: 'working', stage: 'make', phase: 'draft', revision: 1, revisionReasons: [], executionRetries: {}, children: [], activeTargets: {}, targetSwitches: [], diagnostics: [], transitions: [], metrics: { submitCalls: 1, continueCalls: 0, queryCalls: 0, ackCalls: 0, machineChecks: 0, reviewRounds: 0, qualityRevisions: 0, acceptanceExerciseRevisions: 0, elapsedMs: 0, modelUsage: 'unknown', modelUsageReason: 'n/a' } },
  };
  const hotReportRuns = {
    'att-hot-50': { sourceId, jobId: 'job-hot-50', attemptId: 'att-hot-50', originSessionId: 'session-50', title: 'Report', targetId: 'target-2', remote: 'remote-0', cwd: '/work/50', authorInput: { x: 1 }, directory: '/reports/50', reportPath: '/reports/50/r.md', revision: 1, reviewerId: 'scott', stage: 'human_review', phase: 'review', executionStatus: 'working', humanReviews: [], createdAt: iso(Date.parse('2026-11-05T00:00:00.000Z')), updatedAt: iso(Date.parse('2026-11-05T00:10:00.000Z')) },
  };
  const subscriptions = Array.from({ length: 4 }, (_, i) => ({
    subscriptionId: `sub-${i}`, originSessionId: `session-${i}`, scope: 'job', jobId: `job-hot-${i}`, target: { kind: 'session', host: 'dsh-local', sessionId: `session-${i}` },
    role: 'observer', events: ['terminal'], mode: 'queue', includeOwner: false, createdAt: iso(Date.parse('2026-11-05T00:00:00.000Z')),
  }));
  const artifactSpaceRefusals = { 'job-hot-60': { at: iso(Date.parse('2026-11-05T00:00:00.000Z')), path: '/shared/x', reason: 'host refused' } };

  const gateway = {
    version: 2,
    jobs: gatewayJobs,
    notices: hotNotices,
    ledger: {
      version: 1, sourceId, jobs: hot.jobs, attempts: hot.attempts, requests: hot.requests, events: hot.events,
      nextSequence: coldEventCount + hot.events.length + 1,
      acceptances, tickets, handoffs, conventions, artifactSpaces, cases, receipts, facts,
    },
    executionNotices: hotExecutionNotices,
    executionCancellations: hotCancellations,
    pptDeliveries: { version: 1, runs: hotPptRuns },
    reportReviews: hotReportRuns,
    processRequests: hotProcessRequests,
    subscriptions,
    artifactSpaceRefusals,
  };

  // Cold side of the archive: cold ledger facts + cold gateway wrapper state.
  const coldGatewayJobs = Array.from({ length: 15 }, (_, i) => ({
    remote: `remote-${i % 2}`, originSessionId: `session-${i % 7}`, taskId: `task-cold-${i}`, contextId: `ctx-cold-${i}`, cwd: `/work/cold/${i}`,
    task: { id: `task-cold-${i}`, contextId: `ctx-cold-${i}`, status: { state: 'TASK_STATE_COMPLETED', timestamp: iso(Date.parse('2026-09-05T00:00:00.000Z')) }, history: [], artifacts: [] },
    checkedAt: iso(Date.parse('2026-09-05T00:00:00.000Z')), ledgerJobId: `job-cold-${i}`, attemptId: `att-cold-${i}`,
  }));
  const coldNotices = Array.from({ length: 8 }, (_, i) => ({
    notice: { noticeId: `notice-cold-${i}`, originSessionId: `session-${i % 7}`, taskId: `task-cold-${i}`, createdAt: iso(Date.parse('2026-09-05T00:00:00.000Z')), kind: 'completed', summary: `old ${i}` },
    acknowledged: true, delivered: true,
  }));
  const coldProcessRequests = Array.from({ length: 4 }, (_, i) => ({
    requestId: `pr-cold-${i}`, jobId: `job-cold-${i}`, attemptId: `att-cold-${i}`, sessionId: `session-${i % 7}`, kind: 'plan',
    planContent: `plan ${i}`, status: 'answered', createdAt: iso(Date.parse('2026-09-05T00:00:00.000Z')), deadlineAt: iso(Date.parse('2026-09-05T01:00:00.000Z')), updatedAt: iso(Date.parse('2026-09-05T00:30:00.000Z')),
    answer: { outcome: 'approved', at: iso(Date.parse('2026-09-05T00:40:00.000Z')) },
  }));
  const coldExecutionNotices = Array.from({ length: 3 }, (_, i) => ({
    noticeId: `exec-notice-cold-${i}`, messageId: `emcold-${i}`, originSessionId: `session-${i % 7}`, jobId: `job-cold-${i}`, attemptId: `att-cold-${i}`,
    executionStatus: 'completed', resultSummary: `rc ${i}`, artifactLinks: [], createdAt: iso(Date.parse('2026-09-05T00:00:00.000Z')), text: `cold body ${i}`, processedAt: iso(Date.parse('2026-09-06T00:00:00.000Z')),
  }));

  const archive = {
    version: 1,
    jobs: coldGatewayJobs,
    notices: coldNotices,
    cancellations: {
      'job-cold-7': { jobId: 'job-cold-7', attemptId: 'att-cold-7', originSessionId: 'session-0', cascade: false, requestedAt: iso(Date.parse('2026-09-05T00:00:00.000Z')), status: 'completed', targets: [], diagnostics: [] },
    },
    pptRuns: {},
    reportRuns: {},
    ledgerJobs: cold.jobs,
    ledgerAttempts: cold.attempts,
    ledgerEvents: cold.events,
    ledgerRequests: cold.requests,
    processRequests: coldProcessRequests,
    executionNotices: coldExecutionNotices,
    archivedAt: iso(Date.parse('2026-09-30T00:00:00.000Z')),
  };

  const archivedRequests = { version: 1, requests: cold.requests, archivedAt: iso(Date.parse('2026-09-30T00:00:05.000Z')) };

  const session = buildSessionFixture();

  return { gateway, archive, archivedRequests, session };
}

function buildSessionFixture(): any {
  const bindings = Array.from({ length: 25 }, (_, i) => ({
    originSessionId: `session-${i}`, host: 'dsh-local', sessionId: `session-${i}`, createdAt: iso(Date.parse('2026-10-01T00:00:00.000Z')),
    hostFingerprint: `fp-${i}`,
  }));
  const statuses = ['pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected'] as const;
  const deliveries = Array.from({ length: 40 }, (_, i) => {
    const status = statuses[i % statuses.length];
    const acceptedNoText = status === 'accepted';
    return {
      originSessionId: `session-${i % 25}`, host: 'dsh-local', sessionId: `session-${i % 25}`, createdAt: iso(Date.parse('2026-10-02T00:00:00.000Z')),
      hostFingerprint: `fp-${i % 25}`, messageId: `msg-${i}`, fromSessionId: i % 3 === 0 ? `session-${(i + 1) % 25}` : undefined,
      text: acceptedNoText ? '' : `message body ${i}`, ...(acceptedNoText ? { textSha256: 'a'.repeat(64) } : {}),
      mode: i % 2 === 0 ? 'queue' : 'steer', notice: i % 4 === 0 ? { form: 'notice', summary: `n ${i}` } : undefined,
      correlation: i % 5 === 0 ? { ticket_id: `t-${i}`, team_id: 'g' } : undefined,
      status, attempts: i % 3, updatedAt: iso(Date.parse('2026-10-02T00:10:00.000Z')),
      ...(status === 'retrying' ? { nextAttemptAt: iso(Date.parse('2026-10-02T00:20:00.000Z')) } : {}),
      ...(status === 'accepted' ? { hostReceiptId: `hr-${i}` } : {}),
      ...(['unknown', 'rejected'].includes(status) ? { error: `err ${i}` } : {}),
      ...(i % 7 === 0 ? { processedAt: iso(Date.parse('2026-10-02T00:30:00.000Z')) } : {}),
      ...(status === 'rejected' ? { resolutionNote: 'gave up' } : {}),
    };
  });
  const targetDeliveries = Array.from({ length: 15 }, (_, i) => ({
    targetKey: `target-${i % 4}`, host: 'dsh-local', sessionId: `session-${i % 4}`, hostFingerprint: `fp-${i % 4}`,
    messageId: `tmsg-${i}`, fromSessionId: `session-${(i + 2) % 25}`, text: `target body ${i}`,
    mode: 'queue', status: statuses[i % statuses.length], attempts: i % 2,
    createdAt: iso(Date.parse('2026-10-03T00:00:00.000Z')), updatedAt: iso(Date.parse('2026-10-03T00:10:00.000Z')),
  }));
  return { version: 1, bindings, deliveries, targetDeliveries };
}

function writeStateDirectory(fixture: { gateway: any; archive?: any; archivedRequests?: any; session?: any }): string {
  const dir = makeTempDir('a2a-sqlite-fixture-');
  writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(fixture.gateway));
  if (fixture.archive) writeFileSync(path.join(dir, 'gateway-archive.json'), JSON.stringify(fixture.archive));
  if (fixture.archivedRequests) writeFileSync(path.join(dir, 'gateway-archived-requests.json'), JSON.stringify(fixture.archivedRequests));
  if (fixture.session) writeFileSync(path.join(dir, 'session-delivery.json'), JSON.stringify(fixture.session));
  return dir;
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

test('large synthetic state round-trips migrate -> verify -> export losslessly', () => {
  const fixture = buildBigFixture();
  const dir = writeStateDirectory(fixture);
  const outDir = makeTempDir('a2a-sqlite-export-');
  try {
    const dbPath = path.join(dir, 'gateway.sqlite');
    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.ok, true);
    assert.equal(report.skipped, false);
    assert.ok(existsSync(dbPath), 'gateway.sqlite was created');
    assert.ok(report.tableCounts.ledger_jobs >= 500, `expected >=500 ledger jobs, got ${report.tableCounts.ledger_jobs}`);
    assert.ok(report.tableCounts.ledger_events >= 5000, `expected >=5000 events, got ${report.tableCounts.ledger_events}`);
    assert.equal(report.tableCounts.ledger_requests, 520, 'hot + cold idempotency keys all present');
    assert.equal(report.tableCounts.session_deliveries, 40);

    const verification = verifySqliteState(dbPath, dir);
    assert.equal(verification.ok, true);
    assert.equal(verification.comparedWithSource, true);
    assert.equal(verification.tableCounts.ledger_events, report.tableCounts.ledger_events);

    const exportReport = exportSqliteToJson(dbPath, outDir);
    assert.equal(exportReport.ok, true);

    const exportedGateway = readJson(path.join(outDir, 'gateway.json'));
    const sourceGateway = readJson(path.join(dir, 'gateway.json'));
    assert.deepEqual(exportedGateway, sourceGateway, 'hot gateway.json is reproduced field-for-field');

    const exportedArchive = readJson(path.join(outDir, 'gateway-archive.json'));
    const sourceArchive = readJson(path.join(dir, 'gateway-archive.json'));
    assert.deepEqual(exportedArchive, sourceArchive, 'cold gateway-archive.json is reproduced');

    const exportedRequests = readJson(path.join(outDir, 'gateway-archived-requests.json'));
    const sourceRequests = readJson(path.join(dir, 'gateway-archived-requests.json'));
    assert.deepEqual(exportedRequests.requests, sourceRequests.requests, 'archived request keys are 100% retained');

    const exportedSession = readJson(path.join(outDir, 'session-delivery.json'));
    const sourceSession = readJson(path.join(dir, 'session-delivery.json'));
    assert.deepEqual(exportedSession, sourceSession, 'session delivery FIFO is reproduced in order');

    // Explicit FIFO-order assertion: the unfinished delivery order is byte-for-byte identical.
    assert.deepEqual(
      exportedSession.deliveries.map((d: any) => d.messageId),
      sourceSession.deliveries.map((d: any) => d.messageId),
      'delivery order preserved',
    );

    // The source JSON files are never touched by migrate/export.
    assert.deepEqual(readJson(path.join(dir, 'gateway.json')), sourceGateway);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('a corrupt gateway-archive.json fails closed and never creates the target database', () => {
  const dir = makeTempDir('a2a-sqlite-corrupt-');
  try {
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ version: 1, jobs: [], notices: [] }));
    writeFileSync(path.join(dir, 'gateway-archive.json'), '{ this is not valid json');
    const dbPath = path.join(dir, 'gateway.sqlite');
    assert.throws(() => migrateJsonStateToSqlite(dir), /gateway-archive\.json/);
    assert.equal(existsSync(dbPath), false, 'no target database is left behind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a v1 gateway.json (no ledger) imports, verifies and exports unchanged', () => {
  const dir = makeTempDir('a2a-sqlite-v1-');
  const outDir = makeTempDir('a2a-sqlite-v1-out-');
  try {
    const gateway = {
      version: 1,
      jobs: [{ remote: 'r', originSessionId: 's', taskId: 't1', contextId: 'c1', cwd: '/w', task: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-01-01T00:00:00.000Z' }, history: [], artifacts: [] }, checkedAt: '2026-01-01T00:00:00.000Z' }],
      notices: [],
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.ok, true);
    assert.equal(report.tableCounts.a2a_jobs, 1);
    const dbPath = path.join(dir, 'gateway.sqlite');
    verifySqliteState(dbPath, dir);
    exportSqliteToJson(dbPath, outDir);
    const exported = readJson(path.join(outDir, 'gateway.json'));
    assert.deepEqual(exported, gateway);
    assert.deepEqual(Object.keys(exported), ['version', 'jobs', 'notices'], 'no ledger key is fabricated for a v1 file');
    assert.equal(existsSync(path.join(outDir, 'gateway-archive.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('nested transaction rolls back only the inner savepoint; a throwing outer transaction rolls back all', () => {
  const dir = makeTempDir('a2a-sqlite-tx-');
  const dbPath = path.join(dir, 'probe.sqlite');
  const db = openGatewaySqlite(dbPath);
  try {
    applyGatewaySqliteSchema(db);
    db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, v TEXT) STRICT');
    db.transaction(() => {
      db.run('INSERT INTO probe (id, v) VALUES (?, ?)', 1, 'outer-1');
      try {
        db.transaction(() => {
          db.run('INSERT INTO probe (id, v) VALUES (?, ?)', 2, 'inner');
          throw new Error('inner failure');
        });
      } catch { /* inner savepoint rolled back, outer continues */ }
      db.run('INSERT INTO probe (id, v) VALUES (?, ?)', 3, 'outer-2');
    });
    let ids = db.all('SELECT id FROM probe ORDER BY id').map(row => Number(row.id));
    assert.deepEqual(ids, [1, 3], 'inner savepoint rolled back, outer rows committed');

    assert.throws(() => db.transaction(() => {
      db.run('INSERT INTO probe (id, v) VALUES (?, ?)', 4, 'discard');
      throw new Error('outer failure');
    }), /outer failure/);
    ids = db.all('SELECT id FROM probe ORDER BY id').map(row => Number(row.id));
    assert.deepEqual(ids, [1, 3], 'outer transaction rolled everything back');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate refuses to overwrite an existing target database', () => {
  const fixture = buildBigFixture();
  const dir = writeStateDirectory({ gateway: { version: 1, jobs: [], notices: [] }, session: fixture.session });
  try {
    const dbPath = path.join(dir, 'gateway.sqlite');
    const first = migrateJsonStateToSqlite(dir);
    assert.equal(first.skipped, false);
    const before = readFileSync(dbPath);
    const beforeStat = statSync(dbPath);
    const second = migrateJsonStateToSqlite(dir);
    assert.equal(second.ok, true);
    assert.equal(second.skipped, true);
    assert.equal(second.reason, 'target-exists');
    const afterStat = statSync(dbPath);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'existing database is untouched');
    assert.deepEqual(readFileSync(dbPath), before, 'existing database bytes are unchanged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify fails closed when a source JSON file changed after migration (SHA-256 cross-check)', () => {
  const dir = makeTempDir('a2a-sqlite-drift-');
  try {
    const gateway = { version: 1, jobs: [], notices: [] };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    migrateJsonStateToSqlite(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    // Unchanged source verifies cleanly (counts, invariants and source SHA-256 all agree).
    verifySqliteState(dbPath, dir);
    // Editing the source after the import must be detected by the recorded SHA-256, not silently ignored.
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ ...gateway, touched: true }));
    assert.throws(() => verifySqliteState(dbPath, dir), /changed since migration/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hot and cold execution notices sharing a noticeId are both preserved (no cross-partition collapse)', () => {
  const dir = makeTempDir('a2a-sqlite-hotcold-');
  const outDir = makeTempDir('a2a-sqlite-hotcold-out-');
  try {
    const gateway = {
      version: 2, jobs: [], notices: [],
      executionNotices: [
        { noticeId: 'dup', messageId: 'm-hot', originSessionId: 's1', jobId: 'j1', attemptId: 'a1', executionStatus: 'canceled', resultSummary: '', createdAt: iso(Date.parse('2026-01-01T00:00:00.000Z')), text: 'hot' },
      ],
    };
    const archive = {
      version: 1, archivedAt: iso(Date.parse('2025-12-01T00:00:00.000Z')), jobs: [], notices: [],
      ledgerJobs: {}, ledgerAttempts: {}, ledgerEvents: [], ledgerRequests: {},
      executionNotices: [
        { noticeId: 'dup', messageId: 'm-cold', originSessionId: 's0', jobId: 'j0', attemptId: 'a0', executionStatus: 'input_required', resultSummary: 'cold', createdAt: iso(Date.parse('2025-11-01T00:00:00.000Z')), text: 'cold' },
        { noticeId: 'cold2', messageId: 'm-cold2', originSessionId: 's0', jobId: 'j0', attemptId: 'a0', executionStatus: 'completed', resultSummary: 'x', createdAt: iso(Date.parse('2025-11-02T00:00:00.000Z')), text: 'cold2' },
      ],
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    writeFileSync(path.join(dir, 'gateway-archive.json'), JSON.stringify(archive));
    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.tableCounts.execution_notices, 3, 'hot + cold rows are all kept, not collapsed by a shared id');
    const dbPath = path.join(dir, 'gateway.sqlite');
    verifySqliteState(dbPath, dir);
    exportSqliteToJson(dbPath, outDir);
    const exportedGateway = readJson(path.join(outDir, 'gateway.json'));
    const exportedArchive = readJson(path.join(outDir, 'gateway-archive.json'));
    assert.equal(exportedGateway.executionNotices.length, 1);
    assert.equal(exportedGateway.executionNotices[0].noticeId, 'dup');
    assert.equal(exportedGateway.executionNotices[0].text, 'hot');
    assert.deepEqual(exportedArchive, archive, 'the cold archive keeps both its notices, including the shared id');
    const coldDup = exportedArchive.executionNotices.find((n: any) => n.noticeId === 'dup');
    assert.ok(coldDup, 'the shared id is present in the cold archive');
    assert.equal(coldDup.text, 'cold', 'the cold snapshot of the shared id is preserved, not overwritten by the hot one');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('a plain a2a command never loads node:sqlite and never prints an ExperimentalWarning', () => {
  const binPath = path.resolve('bin/a2a.ts');
  const moduleUrl = pathToFileURL(binPath).href;
  const script = `import(${JSON.stringify(moduleUrl)}).then(m => m.runA2ACli(['invoke', '--help'])).catch(error => { console.error(error); process.exit(1); })`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { cwd: path.resolve('.'), encoding: 'utf8' });
  assert.equal(result.status, 0, `child exited non-zero: ${result.stderr}`);
  assert.match(result.stdout, /Usage:/, 'help was printed');
  assert.doesNotMatch(result.stderr, /ExperimentalWarning/, 'no ExperimentalWarning on stderr');
  assert.doesNotMatch(result.stderr, /node:sqlite|SQLite is an experimental feature/, 'node:sqlite was not loaded');
});

// ---------------------------------------------------------------------------------------------
// PR #74 Round 2 regressions (M1/M2/M3/S3/S7/S8/S9)
// ---------------------------------------------------------------------------------------------

test('M1: the same jobId/attemptId in hot and cold partitions both survive; verify counts both and export keeps each side', () => {
  const dir = makeTempDir('a2a-sqlite-dupid-');
  const outDir = makeTempDir('a2a-sqlite-dupid-out-');
  try {
    const hotJob = { sourceId: 'src', jobId: 'job-dup', originSessionId: 's1', executionStatus: 'working', updatedAt: iso(Date.parse('2026-11-01T00:00:00.000Z')), title: 'hot title' };
    const coldJob = { sourceId: 'src', jobId: 'job-dup', originSessionId: 's0', executionStatus: 'completed', updatedAt: iso(Date.parse('2026-09-01T00:00:00.000Z')), title: 'cold title' };
    const hotAttempt = { attemptId: 'att-dup', jobId: 'job-dup', submissionStatus: 'accepted', executionStatus: 'working', input: { prompt: 'hot' } };
    const coldAttempt = { attemptId: 'att-dup', jobId: 'job-dup', submissionStatus: 'accepted', executionStatus: 'completed', input: { prompt: 'cold' } };
    const gateway = {
      version: 2, jobs: [], notices: [],
      ledger: { version: 1, sourceId: 'src', jobs: { 'job-dup': hotJob }, attempts: { 'att-dup': hotAttempt }, requests: {}, events: [], nextSequence: 1 },
    };
    const archive = {
      version: 1, archivedAt: iso(Date.parse('2026-09-30T00:00:00.000Z')), jobs: [], notices: [],
      ledgerJobs: { 'job-dup': coldJob }, ledgerAttempts: { 'att-dup': coldAttempt }, ledgerEvents: [], ledgerRequests: {},
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    writeFileSync(path.join(dir, 'gateway-archive.json'), JSON.stringify(archive));

    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.tableCounts.ledger_jobs, 2, 'hot + cold rows for the same jobId are both kept, not collapsed');
    assert.equal(report.tableCounts.ledger_attempts, 2, 'hot + cold rows for the same attemptId are both kept');
    assert.equal(report.receipt.checks.foreignKey, 'no-declared-fks', 'S2: no FK constraints are not reported as verified-ok');

    const dbPath = path.join(dir, 'gateway.sqlite');
    const verification = verifySqliteState(dbPath, dir);
    assert.equal(verification.tableCounts.ledger_jobs, 2, 'verify checks the hot + cold partition counts, not a deduped set');
    assert.equal(verification.tableCounts.ledger_attempts, 2);

    exportSqliteToJson(dbPath, outDir);
    const exportedGateway = readJson(path.join(outDir, 'gateway.json'));
    const exportedArchive = readJson(path.join(outDir, 'gateway-archive.json'));
    assert.equal(exportedGateway.ledger.jobs['job-dup'].executionStatus, 'working', 'gateway.json keeps the hot version');
    assert.equal(exportedGateway.ledger.jobs['job-dup'].title, 'hot title');
    assert.equal(exportedGateway.ledger.attempts['att-dup'].executionStatus, 'working');
    assert.equal(exportedArchive.ledgerJobs['job-dup'].executionStatus, 'completed', 'gateway-archive.json keeps the cold version');
    assert.equal(exportedArchive.ledgerJobs['job-dup'].title, 'cold title');
    assert.equal(exportedArchive.ledgerAttempts['att-dup'].executionStatus, 'completed');
    assert.deepEqual(exportedArchive.ledgerJobs, archive.ledgerJobs, 'the whole cold job map is preserved');
    assert.deepEqual(exportedArchive.ledgerAttempts, archive.ledgerAttempts, 'the whole cold attempt map is preserved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('M2: checkpointTruncate fails closed (busy) while a reader blocks WAL truncation', () => {
  const dir = makeTempDir('a2a-sqlite-checkpoint-');
  const dbPath = path.join(dir, 'probe.sqlite');
  const writer = openGatewaySqlite(dbPath);
  try {
    writer.exec('CREATE TABLE IF NOT EXISTS probe (x TEXT)');
    writer.run('INSERT INTO probe (x) VALUES (?)', 'a');
    const reader = openGatewaySqlite(dbPath, { securePermissions: false });
    try {
      reader.exec('BEGIN');
      reader.all('SELECT * FROM probe');
      assert.throws(() => writer.checkpointTruncate(), /did not complete cleanly|busy=1/, 'a blocked truncate is an error, not swallowed');
    } finally {
      try { reader.exec('ROLLBACK'); } catch { /* ignore */ }
      reader.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: a non-empty temp WAL is detected (never treated as clean) while an empty/absent WAL is clean', () => {
  const dir = makeTempDir('a2a-sqlite-walguard-');
  try {
    const temp = path.join(dir, 'x.migrating-probe');
    writeFileSync(temp, 'main');
    assert.equal(hasNonEmptyWal(temp), false, 'absent -wal is clean');
    writeFileSync(`${temp}-wal`, 'committed-pages');
    assert.equal(hasNonEmptyWal(temp), true, 'a non-empty -wal is not clean');
    writeFileSync(`${temp}-wal`, '');
    assert.equal(hasNonEmptyWal(temp), false, 'a zero-byte -wal is clean');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: a non-empty temp WAL is refused before publish and the WAL is left intact, never unlinked', () => {
  const dir = makeTempDir('a2a-sqlite-walrefuse-');
  try {
    const temp = path.join(dir, 'x.migrating-guard');
    writeFileSync(temp, 'main');
    writeFileSync(`${temp}-wal`, 'committed-pages');
    assert.throws(() => assertTempWalTruncated(temp), /Refusing to publish/);
    assert.equal(existsSync(`${temp}-wal`), true, 'the non-empty WAL is NOT unlinked');
    assert.equal(readFileSync(`${temp}-wal`, 'utf8'), 'committed-pages', 'the WAL bytes are preserved for inspection');
    // An empty WAL is fine to publish.
    writeFileSync(`${temp}-wal`, '');
    assert.doesNotThrow(() => assertTempWalTruncated(temp));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: a successful migrate leaves no WAL/SHM behind and the published database re-verifies read-only', () => {
  const dir = makeTempDir('a2a-sqlite-cleanpublish-');
  try {
    const gateway = {
      version: 2, jobs: [], notices: [],
      ledger: { version: 1, sourceId: 'src', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 1 },
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    const report = migrateJsonStateToSqlite(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    assert.ok(existsSync(dbPath));
    assert.equal(existsSync(`${dbPath}-wal`), false, 'no stray WAL after publish');
    assert.equal(existsSync(`${dbPath}-shm`), false, 'no stray SHM after publish');
    // verify opens the published DB read-only and re-checks integrity/counts.
    assert.equal(verifySqliteState(dbPath, dir).ok, true);
    assert.equal(report.tableCounts.ledger_requests, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3: export refuses the database directory / an existing gateway.json and leaves bytes untouched; allowOverwrite overrides', () => {
  const dir = makeTempDir('a2a-sqlite-exportguard-');
  const outDir = makeTempDir('a2a-sqlite-exportguard-out-');
  try {
    const gateway = { version: 1, jobs: [], notices: [] };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    migrateJsonStateToSqlite(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');

    const dbDirBytes = readFileSync(path.join(dir, 'gateway.json'));
    assert.throws(() => exportSqliteToJson(dbPath, dir), /Refusing to export/, 'export into dirname(dbPath) is refused by default');
    assert.deepEqual(readFileSync(path.join(dir, 'gateway.json')), dbDirBytes, 'the live gateway.json is byte-for-byte untouched');

    const sentinel = Buffer.from('{"sentinel":true}');
    writeFileSync(path.join(outDir, 'gateway.json'), sentinel);
    assert.throws(() => exportSqliteToJson(dbPath, outDir), /Refusing to export/, 'an existing gateway.json is refused by default');
    assert.deepEqual(readFileSync(path.join(outDir, 'gateway.json')), sentinel, 'the existing file is byte-for-byte untouched');

    const report = exportSqliteToJson(dbPath, outDir, { allowOverwrite: true });
    assert.equal(report.ok, true, 'allowOverwrite permits the overwrite');
    assert.deepEqual(readJson(path.join(outDir, 'gateway.json')), gateway, 'the file is now the reconstructed gateway.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S3: session-delivery.json is validated strictly — duplicate binding and unknown keys fail closed', () => {
  const makeSession = () => ({
    version: 1,
    bindings: [
      { originSessionId: 's1', host: 'dsh-local', sessionId: 's1', createdAt: iso(Date.parse('2026-10-01T00:00:00.000Z')), hostFingerprint: 'fp-1' },
    ],
    deliveries: [],
  });
  // Duplicate originSessionId binding.
  const dupDir = makeTempDir('a2a-sqlite-sessiondup-');
  try {
    const session = makeSession();
    session.bindings.push({ ...session.bindings[0] });
    writeFileSync(path.join(dupDir, 'gateway.json'), JSON.stringify({ version: 1, jobs: [], notices: [] }));
    writeFileSync(path.join(dupDir, 'session-delivery.json'), JSON.stringify(session));
    assert.throws(() => migrateJsonStateToSqlite(dupDir), /duplicate binding/);
    assert.equal(existsSync(path.join(dupDir, 'gateway.sqlite')), false);
  } finally {
    rmSync(dupDir, { recursive: true, force: true });
  }
  // Unknown key (schema is .strict()).
  const unknownDir = makeTempDir('a2a-sqlite-sessionunknown-');
  try {
    const session: any = makeSession();
    session.bindings[0].evil = true;
    writeFileSync(path.join(unknownDir, 'gateway.json'), JSON.stringify({ version: 1, jobs: [], notices: [] }));
    writeFileSync(path.join(unknownDir, 'session-delivery.json'), JSON.stringify(session));
    assert.throws(() => migrateJsonStateToSqlite(unknownDir), /does not match the SessionDelivery state schema/);
    assert.equal(existsSync(path.join(unknownDir, 'gateway.sqlite')), false);
  } finally {
    rmSync(unknownDir, { recursive: true, force: true });
  }
});

test('S7: transaction() rejects an async callback and rolls the work back', () => {
  const dir = makeTempDir('a2a-sqlite-asynctx-');
  const dbPath = path.join(dir, 'probe.sqlite');
  const db = openGatewaySqlite(dbPath);
  try {
    applyGatewaySqliteSchema(db);
    db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, v TEXT) STRICT');
    assert.throws(() => db.transaction(async () => {
      db.run('INSERT INTO probe (id, v) VALUES (?, ?)', 1, 'should-roll-back');
    }), /thenable|async/);
    const rows = db.all('SELECT id FROM probe');
    assert.equal(rows.length, 0, 'the async transaction body was rolled back, not silently committed');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S8: archive.ledgerRequests and gateway-archived-requests.json key sets are restored separately (no bucket merge)', () => {
  const dir = makeTempDir('a2a-sqlite-buckets-');
  const outDir = makeTempDir('a2a-sqlite-buckets-out-');
  try {
    const reqA = { digest: 'da', jobId: 'j-a', attemptId: 'a-a' };
    const reqB = { digest: 'db', jobId: 'j-b', attemptId: 'a-b' };
    const reqC = { digest: 'dc', jobId: 'j-c', attemptId: 'a-c' };
    const keyA = requestKey('src', 'origin-a', 'submit', 'c-a');
    const keyB = requestKey('src', 'origin-b', 'submit', 'c-b');
    const keyC = requestKey('src', 'origin-c', 'submit', 'c-c');
    const gateway = {
      version: 2, jobs: [], notices: [],
      ledger: { version: 1, sourceId: 'src', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 1 },
    };
    const archive = {
      version: 1, archivedAt: iso(Date.parse('2026-09-30T00:00:00.000Z')), jobs: [], notices: [],
      ledgerJobs: {}, ledgerAttempts: {}, ledgerEvents: [], ledgerRequests: { [keyA]: reqA, [keyB]: reqB },
    };
    const archivedRequests = { version: 1, requests: { [keyB]: reqB, [keyC]: reqC }, archivedAt: iso(Date.parse('2026-09-30T00:00:05.000Z')) };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    writeFileSync(path.join(dir, 'gateway-archive.json'), JSON.stringify(archive));
    writeFileSync(path.join(dir, 'gateway-archived-requests.json'), JSON.stringify(archivedRequests));

    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.tableCounts.ledger_requests, 3, 'the union A/B/C is stored once each');
    const dbPath = path.join(dir, 'gateway.sqlite');
    verifySqliteState(dbPath, dir);
    exportSqliteToJson(dbPath, outDir);

    const exportedArchive = readJson(path.join(outDir, 'gateway-archive.json'));
    const exportedRequests = readJson(path.join(outDir, 'gateway-archived-requests.json'));
    assert.deepEqual(exportedArchive.ledgerRequests, archive.ledgerRequests, 'archive.ledgerRequests keeps exactly {A,B}');
    assert.deepEqual(exportedRequests.requests, archivedRequests.requests, 'gateway-archived-requests.json keeps exactly {B,C}');
    assert.deepEqual(Object.keys(exportedArchive.ledgerRequests).sort(), [keyA, keyB].sort());
    assert.deepEqual(Object.keys(exportedRequests.requests).sort(), [keyB, keyC].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S9: unknown keys on the pptDeliveries sub-object survive migrate -> export', () => {
  const dir = makeTempDir('a2a-sqlite-pptextra-');
  const outDir = makeTempDir('a2a-sqlite-pptextra-out-');
  try {
    const gateway = {
      version: 2, jobs: [], notices: [],
      pptDeliveries: {
        version: 1,
        runs: { 'att-x': { jobId: 'j-x', attemptId: 'att-x', executionStatus: 'working', revision: 2 } },
        forwardCompatFlag: true,
        note: { added: 'by-a-later-pr' },
      },
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    migrateJsonStateToSqlite(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    verifySqliteState(dbPath, dir);
    exportSqliteToJson(dbPath, outDir);
    const exported = readJson(path.join(outDir, 'gateway.json'));
    assert.deepEqual(exported.pptDeliveries, gateway.pptDeliveries, 'pptDeliveries keeps its unknown sub-keys');
    assert.equal(exported.pptDeliveries.forwardCompatFlag, true);
    assert.deepEqual(exported.pptDeliveries.note, { added: 'by-a-later-pr' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S-4 regression: session-delivery.json with a delivery that no longer matches its binding fails closed (shared validator)', () => {
  // Before PR-C2 the migration kept a private copy of the schema that only re-checked duplicates and
  // silently accepted a binding-mismatched delivery the live SessionDelivery loader rejects. This is
  // the CR R2 C4/S-4 drift; the migration now reuses the one authoritative validator.
  const dir = makeTempDir('a2a-sqlite-bindingmismatch-');
  try {
    const createdAt = iso(Date.parse('2026-10-01T00:00:00.000Z'));
    const session = {
      version: 1,
      bindings: [{ originSessionId: 's1', host: 'dsh-local', sessionId: 's1', createdAt, hostFingerprint: 'fp-binding' }],
      deliveries: [{
        originSessionId: 's1', host: 'dsh-local', sessionId: 's1', createdAt, hostFingerprint: 'fp-other',
        messageId: 'msg-1', text: 'body', status: 'pending', attempts: 0, updatedAt: createdAt,
      }],
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ version: 1, jobs: [], notices: [] }));
    writeFileSync(path.join(dir, 'session-delivery.json'), JSON.stringify(session));
    assert.throws(() => migrateJsonStateToSqlite(dir), /Session delivery binding mismatch/);
    assert.equal(existsSync(path.join(dir, 'gateway.sqlite')), false, 'a rejected source leaves no database behind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session_host_migrations round-trips through migrate -> verify -> export-json losslessly', () => {
  const dir = makeTempDir('a2a-sqlite-hostmigrations-');
  const outDir = makeTempDir('a2a-sqlite-hostmigrations-out-');
  try {
    const createdAt = iso(Date.parse('2026-12-15T00:00:00.000Z'));
    const session = {
      version: 1,
      bindings: [{ originSessionId: 's1', host: 'dsh-local', sessionId: 's1', createdAt, hostFingerprint: 'fp-synthetic' }],
      deliveries: [{
        originSessionId: 's1', host: 'dsh-local', sessionId: 's1', createdAt, hostFingerprint: 'fp-synthetic',
        messageId: 'msg-1', text: 'body', status: 'pending', attempts: 0, updatedAt: createdAt,
      }],
      hostMigrations: [{
        migrationId: 'host-migration-1', host: 'dsh-local',
        updatedBindings: 1, updatedDeliveries: 1, updatedTargetDeliveries: 0,
        releasedDeliveries: 0, releasedTargetDeliveries: 0,
        note: 'synthetic audit note', migratedAt: createdAt,
      }],
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ version: 1, jobs: [], notices: [] }));
    writeFileSync(path.join(dir, 'session-delivery.json'), JSON.stringify(session));
    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.tableCounts.session_host_migrations, 1);
    verifySqliteState(path.join(dir, 'gateway.sqlite'), dir);
    exportSqliteToJson(path.join(dir, 'gateway.sqlite'), outDir);
    assert.deepEqual(readJson(path.join(outDir, 'session-delivery.json')), session,
      'hostMigrations survives migrate, verify and export with every field intact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('session_rotations round-trips through migrate -> verify -> export-json losslessly', () => {
  const dir = makeTempDir('a2a-sqlite-rotations-');
  const outDir = makeTempDir('a2a-sqlite-rotations-out-');
  try {
    const rotatedAt = iso(Date.parse('2026-12-24T00:00:00.000Z'));
    const receipt = {
      rotationId: 'rot-1',
      fromOriginSessionId: 'session-old',
      toOriginSessionId: 'session-new',
      host: 'dsh-local',
      rotatedAt,
      reason: 'weekly quota hit',
      migrated: {
        jobs: ['job-1'],
        todos: 1,
        processRequests: 0,
        executionNotices: 0,
        remoteNotices: 1,
        subscriptions: 0,
        reviewerBindings: 0,
        cases: 0,
        heartbeatMigrated: true,
      },
      successionDepth: 1,
    };
    const gateway = {
      version: 2,
      jobs: [],
      notices: [],
      sessionRotations: {
        'session-old': {
          rotationId: 'rot-1',
          fromOriginSessionId: 'session-old',
          toOriginSessionId: 'session-new',
          host: 'dsh-local',
          clientRequestId: 'req-rot-1',
          requestDigest: 'a'.repeat(64),
          rotatedAt,
          reason: 'weekly quota hit',
          receipt,
        },
      },
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.tableCounts.session_rotations, 1);
    verifySqliteState(path.join(dir, 'gateway.sqlite'), dir);
    exportSqliteToJson(path.join(dir, 'gateway.sqlite'), outDir);
    assert.deepEqual(readJson(path.join(outDir, 'gateway.json')).sessionRotations, gateway.sessionRotations,
      'sessionRotations survives migrate, verify and export with every field intact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('logical_sessions and session_shell_index round-trip through migrate -> verify -> export-json losslessly', () => {
  const dir = makeTempDir('a2a-sqlite-logical-');
  const outDir = makeTempDir('a2a-sqlite-logical-out-');
  try {
    const t0 = iso(Date.parse('2026-12-24T00:00:00.000Z'));
    const t1 = iso(Date.parse('2026-12-25T00:00:00.000Z'));
    const gateway = {
      version: 2,
      jobs: [],
      notices: [],
      logicalSessions: {
        'sa-pm-1': {
          logicalSessionId: 'sa-pm-1',
          kind: 'resident',
          capabilities: { pm: true, resident: true, homeCwd: '/repo', roleKind: 'pm', roleId: 'sa-pm-1' },
          status: 'active',
          currentShell: { sessionId: 'session-new', host: 'dsh-local', boundAt: t1 },
          shells: [
            { sessionId: 'session-old', host: 'dsh-local', boundAt: t0, retiredAt: t1, archived: true, rotatedOutTo: 'session-new', reason: 'rotate' },
            { sessionId: 'session-new', host: 'dsh-local', boundAt: t1 },
          ],
          source: 'rotate',
          createdAt: t0,
          updatedAt: t1,
        },
      },
      sessionShellIndex: {
        'sa-pm-1': 'sa-pm-1',
        'session-old': 'sa-pm-1',
        'session-new': 'sa-pm-1',
      },
    };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify(gateway));
    const report = migrateJsonStateToSqlite(dir);
    assert.equal(report.tableCounts.logical_sessions, 1);
    assert.equal(report.tableCounts.session_shell_index, 3);
    verifySqliteState(path.join(dir, 'gateway.sqlite'), dir);
    exportSqliteToJson(path.join(dir, 'gateway.sqlite'), outDir);
    const exported = readJson(path.join(outDir, 'gateway.json'));
    assert.deepEqual(exported.logicalSessions, gateway.logicalSessions,
      'logicalSessions survives migrate, verify and export with every field intact');
    assert.deepEqual(exported.sessionShellIndex, gateway.sessionShellIndex,
      'sessionShellIndex survives migrate, verify and export with every key intact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});
