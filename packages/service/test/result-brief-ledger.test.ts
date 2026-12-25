import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { SqliteGatewayStorage } from '../src/a2a/gateway-storage-sqlite.js';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { formatNotice } from '../src/a2a/notices.js';
import { testCapacity } from './capacity-fixture.js';
import type { A2ABackend, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

const ORIGIN = 'root-origin';
const target = { targetId: 'dsh-host' };

/** A ledger whose every mutation is captured, so a restart can be simulated exactly. */
function jsonLedger(): { ledger: JobLedger; saved: () => LedgerState | undefined } {
  let saved: LedgerState | undefined;
  const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
  return { ledger, saved: () => saved };
}

/** One accepted attempt of a real job, observed as completed. */
function completeAttempt(ledger: JobLedger, brief?: string) {
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: target, input: { prompt: 'do it' } });
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', taskId: attemptId, sessionId: 'session-a' }, { executionStatus: 'working' });
  ledger.observe(attemptId, {
    executionStatus: 'completed',
    resultSummary: '交付说明：三个文件已生成。',
    resultDigest: 'b'.repeat(64),
    resultRevision: 'result-1',
    ...(brief !== undefined ? { resultBrief: brief, resultBriefMeta: { source: 'fallback', frozenAt: '2026-12-23T10:00:00.000Z' } } : {}),
  });
  return { jobId: prepared.job.jobId, attemptId };
}

test('the ledger freezes resultBrief on the first terminal observation and never overwrites it', () => {
  const { ledger } = jsonLedger();
  const { attemptId } = completeAttempt(ledger, 'frozen-brief');
  const frozen = ledger.getAttempt(attemptId);
  assert.equal(frozen.result?.resultBrief, 'frozen-brief');
  assert.equal(frozen.result?.resultBriefMeta?.source, 'fallback');
  assert.equal(frozen.result?.resultSummary, '交付说明：三个文件已生成。', 'the original summary is untouched');
  assert.equal(frozen.result?.resultDigest, 'b'.repeat(64), 'the original digest is untouched');

  // A repeated observation of the same round must not replace the frozen brief.
  ledger.observe(attemptId, { resultBrief: 'second-brief', resultSummary: '另一段说明。' });
  const afterRepeat = ledger.getAttempt(attemptId);
  assert.equal(afterRepeat.result?.resultBrief, 'frozen-brief', 'a repeated observe keeps the frozen brief');
  assert.equal(afterRepeat.result?.resultSummary, '另一段说明。', 'the summary still follows the new observation');

  // A brief-only attach on a completed round with no result must not synthesize resultRevision/digest or emit an event.
  const bare = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: target, input: { prompt: 'bare' } });
  ledger.markDispatching(bare.attempt.attemptId);
  ledger.accept(bare.attempt.attemptId, { provider: 'a2a', taskId: bare.attempt.attemptId }, { executionStatus: 'completed' });
  const seqBefore = ledger.readonlyState().events.length;
  const attached = ledger.observe(bare.attempt.attemptId, {
    resultBrief: 'bare-brief',
    resultBriefMeta: { source: 'fallback', frozenAt: '2026-12-23T10:01:00.000Z' },
  });
  assert.equal(attached.persisted, true);
  assert.equal(attached.attempt.result?.resultBrief, 'bare-brief');
  assert.equal(attached.attempt.result?.resultRevision, undefined, 'brief-only attach never synthesizes resultRevision');
  assert.equal(attached.attempt.result?.resultDigest, undefined, 'brief-only attach never synthesizes resultDigest');
  assert.equal(ledger.readonlyState().events.length, seqBefore, 'brief-only attach emits no ledger event');
  assert.equal(ledger.observe(bare.attempt.attemptId, { resultBrief: 'ignored' }).persisted, false);

  // A new round of the same job freezes its OWN brief; the old round keeps its own.
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: target, input: { prompt: 'retry' } });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: prepared.attempt.attemptId }, { executionStatus: 'working' });
  ledger.observe(prepared.attempt.attemptId, { executionStatus: 'completed', resultSummary: '第二轮。', resultDigest: 'c'.repeat(64) });
  assert.equal(ledger.getAttempt(attemptId).result?.resultBrief, 'frozen-brief');
  assert.equal(ledger.getAttempt(prepared.attempt.attemptId).result?.resultBrief, undefined,
    'a round without a brief is never back-filled with a fabricated one');
});

test('the frozen brief survives a JSON restart and stays absent on an old attempt', () => {
  const { ledger, saved } = jsonLedger();
  const { attemptId } = completeAttempt(ledger, 'frozen-brief');
  const state = saved()!;
  const restarted = new JobLedger(state, () => {});
  assert.equal(restarted.getAttempt(attemptId).result?.resultBrief, 'frozen-brief');
  assert.equal(restarted.getAttempt(attemptId).result?.resultBriefMeta?.frozenAt, '2026-12-23T10:00:00.000Z');

  // An attempt recorded BEFORE the feature existed keeps working: no brief, no fabricated value.
  const legacy: LedgerState = structuredClone(state);
  delete legacy.attempts[attemptId]!.result!.resultBrief;
  delete legacy.attempts[attemptId]!.result!.resultBriefMeta;
  const legacyLedger = new JobLedger(legacy, () => {});
  assert.equal(legacyLedger.getAttempt(attemptId).result?.resultBrief, undefined);
  assert.equal(legacyLedger.getAttempt(attemptId).result?.resultSummary, '交付说明：三个文件已生成。');
});

test('the frozen brief is persisted by the SQLite ledger backend', t => {
  const directory = mkdtempSync(join(tmpdir(), 'result-brief-sqlite-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const storage = new SqliteGatewayStorage(directory);
  let attemptId: string;
  try {
    const ledger = new JobLedger(undefined, () => {}, storage.ledgerBackend);
    ({ attemptId } = completeAttempt(ledger, 'sqlite-brief'));
    assert.equal(ledger.getAttempt(attemptId).result?.resultBrief, 'sqlite-brief');
  } finally { storage.close(); }
  // Reopen: the brief is still there, so the ledger really is the single authority.
  const reopened = new SqliteGatewayStorage(directory);
  try {
    const row = reopened.ledgerBackend.findAttempt(attemptId);
    assert.equal(row?.result?.resultBrief, 'sqlite-brief');
    assert.equal(row?.result?.resultBriefMeta?.source, 'fallback');
    assert.equal(row?.result?.resultSummary, '交付说明：三个文件已生成。');
  } finally { reopened.close(); }
});

class CompletingBackend implements A2ABackend {
  async prepare(input: { cwd?: string; agentPreset?: string }): Promise<A2ATarget> {
    return { sessionId: `session-${Math.random()}`, cwd: input.cwd ?? '/tmp', agentPreset: input.agentPreset };
  }
  async run(): Promise<A2ARunResult> {
    return { outcome: 'completed', text: '排版已完成，演示文稿已生成。' };
  }
}

async function until<T>(operation: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error('Test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('execution_get and the completion notice expose the ledger-frozen resultBrief', async t => {
  const root = await mkdtemp(join(tmpdir(), 'result-brief-gateway-'));
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend: new CompletingBackend(), capacity: testCapacity(root), publicUrl: url,
    stateDirectory: join(root, 'host'), token: 'synthetic-token', defaultAgentPreset: 'coding' });
  const gateway = new RemoteAgentGateway({ stateDirectory: join(root, 'client'), port: 0,
    remotes: { wsl: { url, token: 'synthetic-token' } }, pollIntervalMs: 50 });
  t.after(async () => {
    await gateway.close(); await host.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true });
  });

  const spawned = await gateway.invoke('remote_agent_spawn', {
    remote: 'wsl', originSessionId: 'parent-a', cwd: '/home/scott/project', prompt: 'run the report', agentPreset: 'coding',
  }) as any;
  const view = await until(() => gateway.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'parent-a', taskId: spawned.taskId }) as Promise<any>,
    value => value.state === 'TASK_STATE_COMPLETED');
  assert.equal(view.result, '排版已完成，演示文稿已生成。');

  const execution = await gateway.invoke('execution_get', { originSessionId: 'parent-a', jobId: view.jobId }) as any;
  assert.ok(typeof execution.resultBrief === 'string' && execution.resultBrief.length > 0,
    'execution_get exposes the frozen brief');
  assert.equal(execution.attempts.at(-1).result.resultBrief, execution.resultBrief,
    'the attempt inside execution_get carries the same brief (no second authority)');
  assert.equal(execution.resultSummary, '排版已完成，演示文稿已生成。', 'the original resultSummary is unchanged');
  assert.ok(execution.resultDigest, 'the original resultDigest is unchanged');

  const inbox = await gateway.invoke('remote_agent_inbox', { originSessionId: 'parent-a' }) as any;
  assert.equal(inbox.notices.length, 1);
  const notice = inbox.notices[0];
  assert.equal(notice.resultBrief, execution.resultBrief);
  assert.equal(notice.jobId, view.jobId);
  assert.equal(notice.attemptId, execution.attemptId);
  const rendered = formatNotice(notice);
  assert.ok(rendered.includes(execution.resultBrief));
  assert.equal(rendered.split(execution.resultBrief).length - 1, 1);
  assert.match(rendered, new RegExp(`jobId=${view.jobId}`));
  assert.match(rendered, new RegExp(`noticeId=${notice.noticeId}`));
});

test('allowManualRecovery clears a frozen failure brief so a fresh completion brief can be frozen', () => {
  const { ledger } = jsonLedger();
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: target, input: { prompt: 'recover me' } });
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', taskId: attemptId }, { executionStatus: 'working' });
  ledger.observe(attemptId, {
    executionStatus: 'failed',
    resultSummary: '任务失败。',
    resultBrief: '旧失败 brief',
    resultBriefMeta: { source: 'fallback', frozenAt: '2026-12-23T10:00:00.000Z' },
  });
  assert.equal(ledger.getAttempt(attemptId).result?.resultBrief, '旧失败 brief');

  ledger.observe(attemptId, {
    executionStatus: 'completed',
    allowManualRecovery: true,
    resultSummary: '人工恢复后完成。',
  });
  const recovered = ledger.getAttempt(attemptId);
  assert.equal(recovered.executionStatus, 'completed');
  assert.equal(recovered.result?.resultBrief, undefined, 'old failure brief must be cleared on manual recovery');
  assert.equal(recovered.result?.resultBriefMeta, undefined);

  const refrozen = ledger.observe(attemptId, {
    resultBrief: '新完成 brief',
    resultBriefMeta: { source: 'fallback', frozenAt: '2026-12-23T10:05:00.000Z' },
  });
  assert.equal(refrozen.persisted, true);
  assert.equal(ledger.getAttempt(attemptId).result?.resultBrief, '新完成 brief');

  // Also verify manual recovery without resultSummary clears the stale failure brief.
  const bare = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: target, input: { prompt: 'recover bare' } });
  ledger.markDispatching(bare.attempt.attemptId);
  ledger.accept(bare.attempt.attemptId, { provider: 'a2a', taskId: bare.attempt.attemptId }, { executionStatus: 'working' });
  ledger.observe(bare.attempt.attemptId, {
    executionStatus: 'failed',
    resultBrief: '旧失败 brief（无新 summary）',
    resultBriefMeta: { source: 'fallback', frozenAt: '2026-12-23T10:00:00.000Z' },
  });
  ledger.observe(bare.attempt.attemptId, { executionStatus: 'completed', allowManualRecovery: true });
  assert.equal(ledger.getAttempt(bare.attempt.attemptId).result?.resultBrief, undefined);
  assert.equal(ledger.getAttempt(bare.attempt.attemptId).result?.resultBriefMeta, undefined);
});
