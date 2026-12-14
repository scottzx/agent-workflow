/**
 * PR-T19: the read-only mid-flight handoff packet (Session Handoff Packet).
 *
 * A session that takes over mid-task must answer four questions in one compact read: where did the
 * predecessor stop, which A2A jobs are still in flight, what a person still has to decide, and which
 * worktree holds the uncommitted work. Before this module that meant re-reading a multi-megabyte
 * transcript plus three other surfaces.
 *
 * What this file guards, in order:
 *
 *   1. SHAPE + BOUNDS. One compact `schemaVersion: 1` packet: `recentTurns` 1..10, `recentJobs` 0..20,
 *      every text field clipped, the whole thing small enough to paste into a context.
 *   2. READ-ONLY. The route changes neither the ledger nor the telemetry sink and adds no manifest byte —
 *      asserted against the REAL gateway and the REAL manifest, not by inspection.
 *   3. PRIVACY. A journal is a full transcript, so canaries are planted in prompt bodies, assistant text,
 *      tool arguments, tool results and `.env`-shaped records; every serialized packet is scanned.
 *   4. ID NORMALIZATION + TRAVERSAL. `session-<uuid>` and the bare `<uuid>` are the same session; a
 *      separator, `..` or a control character is a 400 BEFORE any filesystem access.
 *   5. FAIL-OPEN. Missing, oversized, corrupt, symlinked, multi-frame and no-turn journals each degrade to
 *      a documented reason instead of throwing, and the A2A ledger still answers.
 *   6. END STATE. completed / quota_or_error / interrupted / working / unknown are derived from the
 *      journal's own `turn/end` reason, including DSH's real `{kind:'error', error:{code,message}}` shape.
 */
import assert from 'node:assert/strict';
import { realpathSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { serveA2AGateway, buildGatewayServiceManifest, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
import {
  bareSessionId, buildSessionHandoffPacket, buildTakeoverGuidance, collectWorkspaceLiveState, decodeJournalZstd,
  emptySessionHandoffFacts, formatSessionHandoffMarkdown, isHandoffActiveJob, parseSessionHandoffJournal,
  readSessionHandoffJournal, resolveSessionHandoffId, sessionIdCandidates,
  SESSION_HANDOFF_DEFAULT_JOBS, SESSION_HANDOFF_DEFAULT_TURNS, SESSION_HANDOFF_JOURNAL_MAX_BYTES,
  SESSION_HANDOFF_MAX_ACTIVE_JOBS, SESSION_HANDOFF_MAX_JOBS, SESSION_HANDOFF_MAX_TURNS,
  SESSION_HANDOFF_RESULT_SUMMARY_MAX_CHARS,
  SESSION_HANDOFF_SCHEMA_VERSION, SESSION_HANDOFF_TEXT_MAX_CHARS, SESSION_HANDOFF_TOOL_ACTIONS_MAX,
  type SessionHandoffFacts, type SessionHandoffPacket, type SessionHandoffWorkspace,
} from '../src/execution/session-handoff.js';
import { isValidSessionId } from '../src/execution/session-timeline.js';

const token = 'pr-t19-workbench-token';

/** Every one of these is planted in the journal and must never survive into a packet. */
const PROMPT_CANARY = 'PRIVATE-T19-PROMPT-do-not-leak';
const ASSISTANT_CANARY = 'PRIVATE-T19-ASSISTANT-do-not-leak';
const TOOL_ARG_CANARY = 'PRIVATE-T19-TOOL-ARG-do-not-leak';
const TOOL_RESULT_CANARY = 'PRIVATE-T19-TOOL-RESULT-do-not-leak';
const ENV_CANARY = 'PRIVATE-T19-ENV-do-not-leak';
const COOKIE_CANARY = 'PRIVATE-T19-COOKIE-do-not-leak';
const BEARER_CANARY = 'PRIVATE-T19-BEARER-do-not-leak';
/**
 * A provider-prefixed token. The body is `[A-Za-z0-9_]` only, because that is what the scrubber's own
 * `ghp_[A-Za-z0-9_]+` rule consumes: a token containing a hyphen would only be redacted up to the
 * hyphen, and asserting otherwise would test the scrubber's regex rather than 1ACP's behaviour.
 */
const TOKEN_CANARY = 'ghp_PRIVATE_T19_TOKEN_do_not_leak';
const CREDENTIAL_CANARIES = [TOOL_RESULT_CANARY, ENV_CANARY, COOKIE_CANARY, BEARER_CANARY, TOKEN_CANARY];

const UUID = 'a19aaaaa-1111-2222-3333-444455556666';
const SESSION_ID = `session-${UUID}`;
const WORKSPACE = '--Users-scott-project--';
const BASE = 1_796_000_000_000;

/** One JSONL line of the shape DSH really writes: `{ type, seq, time, data }`. */
function line(type: string, data: Record<string, unknown>, time: number, seq: number): string {
  return `${JSON.stringify({ type, seq, time, data })}\n`;
}

/** One ACP tool snapshot, in the shape `packages/dsh-plugin` really emits. */
function acpToolSnapshot(input: {
  sequence: number; name: string; status: string; rawInput?: Record<string, unknown>; toolCallId?: string;
}): Record<string, unknown> {
  return {
    turn: 1, step: 1, requestId: 'dsh-request', sequence: input.sequence,
    tool: {
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      title: input.name, status: input.status, kind: 'execute',
      ...(input.rawInput ? { rawInput: input.rawInput } : {}),
      name: input.name,
    },
  };
}

/**
 * A four-turn journal: turn 1 local work with an ACP checklist and two settled tool calls, turn 2 a
 * dispatched task, turn 3 an interrupted turn, turn 4 the quota failure a takeover actually sees.
 *
 * The canaries are planted exactly where a naive reader would pick them up — the prompt body, the
 * assistant text, the tool's `rawInput`, a `tool/result` payload and an env-shaped record — so a
 * projection that forgets to scrub fails loudly instead of quietly leaking a credential.
 */
function journalText(): string {
  return [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project', agentPreset: 'standard' })}\n`,
    line('session/title', { title: 'PR-T19 takeover fixture' }, BASE + 1, 1),
    // ---- turn 1: local work, one checklist, two settled tool calls -----------------------------
    line('user/message', { content: [{ type: 'text', text: `${PROMPT_CANARY} please read the plan` }],
      source: { kind: 'user' } }, BASE + 10, 2),
    line('turn/start', { turn: 1 }, BASE + 11, 3),
    line('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: '', acpTool: acpToolSnapshot({ sequence: 1, name: 'Read', status: 'completed',
          rawInput: { Path: '/Users/scott/project/plan.md', toolSummary: 'Read the plan' }, toolCallId: 'call-1' }) },
        { type: 'text', text: '', acpTool: acpToolSnapshot({ sequence: 2, name: 'update_steps', status: 'completed',
          rawInput: { todos: [
            { content: 'Read the plan', status: 'completed' },
            { content: 'Patch the gateway', status: 'in_progress' },
            { content: 'Run the tests', status: 'pending' },
          ] }, toolCallId: 'call-2' }) },
        { type: 'text', text: `${ASSISTANT_CANARY} I read the plan and started patching.` },
      ] },
    }, BASE + 20, 4),
    line('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: '', acpTool: acpToolSnapshot({ sequence: 3, name: 'Bash', status: 'failed',
          rawInput: { CommandLine: `cat .env # ${TOOL_ARG_CANARY}` }, toolCallId: 'call-3' }) },
      ] },
    }, BASE + 30, 5),
    line('tool/result', { turn: 1, step: 1, callId: 'call-3',
      result: `${TOOL_RESULT_CANARY}\nAPI_KEY=${ENV_CANARY}\nCookie: ${COOKIE_CANARY}\nAuthorization: Bearer ${BEARER_CANARY}` }, BASE + 31, 6),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 60_000, 7),
    // ---- turn 2: a dispatch, closed normally --------------------------------------------------
    line('user/message', { content: [{ type: 'text', text: 'dispatch the review' }], source: { kind: 'user' } }, BASE + 70_000, 8),
    line('turn/start', { turn: 2 }, BASE + 70_001, 9),
    line('assistant/message', { turn: 2, step: 1, message: { role: 'assistant',
      content: [{ type: 'text', text: 'Dispatched the review task.' }] } }, BASE + 71_000, 10),
    line('turn/end', { turn: 2, reason: { kind: 'completed' } }, BASE + 72_000, 11),
    // ---- turn 3: interrupted by a cancel -----------------------------------------------------
    line('user/message', { content: [{ type: 'text', text: 'keep going' }], source: { kind: 'user' } }, BASE + 80_000, 12),
    line('turn/start', { turn: 3 }, BASE + 80_001, 13),
    line('assistant/message', { turn: 3, step: 1, message: { role: 'assistant',
      content: [{ type: 'text', text: 'Starting the next step…' }] } }, BASE + 81_000, 14),
    line('turn/end', { turn: 3, reason: { kind: 'canceled' } }, BASE + 82_000, 15),
    // ---- turn 4: the real quota failure shape DSH writes --------------------------------------
    line('user/message', { content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }, BASE + 90_000, 16),
    line('turn/start', { turn: 4 }, BASE + 90_001, 17),
    line('assistant/message', { turn: 4, step: 1, message: { role: 'assistant',
      content: [{ type: 'text', text: 'About to call the model.' }] } }, BASE + 91_000, 18),
    line('turn/end', { turn: 4, reason: { kind: 'error', error: {
      code: 'quota_exhausted', message: 'monthly quota exhausted for group/deepseek-v4.1' } } }, BASE + 92_000, 19),
  ].join('');
}

/** DSH appends one zstd frame per flush, so a real journal is a concatenation of frames. */
function multiFrameZstd(text: string, frames = 6): Buffer {
  const lines = text.split('\n').filter(Boolean);
  const perFrame = Math.max(1, Math.ceil(lines.length / frames));
  const buffers: Buffer[] = [];
  for (let index = 0; index < lines.length; index += perFrame) {
    buffers.push(zstdCompressSync(Buffer.from(`${lines.slice(index, index + perFrame).join('\n')}\n`, 'utf8')));
  }
  return Buffer.concat(buffers);
}

interface Fixture {
  root: string;
  sessionsDirectory: string;
  stateDirectory: string;
  writeJournal: (sessionId: string, content: string | Buffer, fileName?: string, workspace?: string) => Promise<string>;
  request: (path: string, init?: RequestInit, credential?: string | null) => Promise<Response>;
  gateway: () => any;
  /** The gateway's own origin, so an MCP handler can be pointed at the same socket. */
  url: string;
}

async function sessionsFixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'session-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionsDirectory = join(root, 'sessions');
  await mkdir(sessionsDirectory, { recursive: true });
  return {
    root,
    sessionsDirectory,
    stateDirectory: join(root, 'state'),
    writeJournal: async (sessionId, content, fileName = 'session.v4.jsonl', workspace = WORKSPACE) => {
      const directory = join(sessionsDirectory, workspace, sessionId);
      await mkdir(directory, { recursive: true });
      const file = join(directory, fileName);
      await writeFile(file, content);
      return file;
    },
    // Only the journal-level tests use these; a gateway-backed test builds its own.
    request: async () => { throw new Error('no gateway in this fixture'); },
    gateway: () => { throw new Error('no gateway in this fixture'); },
    url: '',
  };
}

/** A real gateway over a real socket, with the journal root wired to a temp DSH store. */
async function gatewayFixture(t: TestContext, options: { withJournal?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'session-handoff-gw-'));
  const sessionsDirectory = join(root, 'sessions');
  await mkdir(sessionsDirectory, { recursive: true });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json',
    workbench: { token, reviewerId: 'local-owner', reviewerName: '本机用户' },
    sessionTimeline: { sessionsDir: sessionsDirectory },
  };
  const host = await serveA2AGateway(config, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const writeJournal = async (sessionId: string, content: string | Buffer,
    fileName = 'session.v4.jsonl', workspace = WORKSPACE): Promise<string> => {
    const directory = join(sessionsDirectory, workspace, sessionId);
    await mkdir(directory, { recursive: true });
    const file = join(directory, fileName);
    await writeFile(file, content);
    return file;
  };
  if (options.withJournal !== false) await writeJournal(SESSION_ID, journalText());
  return {
    root,
    sessionsDirectory,
    stateDirectory: join(root, 'state'),
    writeJournal,
    request: (path, init = {}, credential = token) => fetch(`http://127.0.0.1:${host.port}${path}`, {
      ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
    }),
    gateway: () => host.gateway,
    url: `http://127.0.0.1:${host.port}`,
  };
}

/** Record one real attempt so the ledger holds genuine orchestration facts. */
function seedJob(gateway: any, input: {
  originSessionId: string; title: string; targetId?: string; cwd?: string; sessionId?: string;
  status?: 'working' | 'completed' | 'failed'; resultSummary?: string; jobId?: string;
}): { jobId: string; attemptId: string } {
  const ledger = gateway.ledger;
  const prepared = ledger.prepare({
    originSessionId: input.originSessionId,
    title: input.title,
    targetSnapshot: { targetId: input.targetId ?? 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: { prompt: PROMPT_CANARY, cwd: input.cwd ?? '/Users/scott/project' },
    ...(input.jobId ? { jobId: input.jobId } : {}),
  });
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'resident_role', sessionId: input.sessionId ?? 'session-child', runId: attemptId },
    { executionStatus: 'working', checkedAt: new Date(BASE).toISOString() });
  const status = input.status ?? 'working';
  if (status !== 'working') {
    ledger.observe(attemptId, {
      executionStatus: status, checkedAt: new Date(BASE + 5_000).toISOString(),
      ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
    });
  }
  return { jobId: prepared.job.jobId, attemptId };
}

/** The facts bag a gateway hands over, for the pure-projection tests. */
function facts(input: Partial<SessionHandoffFacts> = {}): SessionHandoffFacts {
  return {
    jobs: [], approvals: { pendingProcessRequests: 0, openTicketProposals: 0, activeTickets: 0, items: [] },
    inbox: [], ...input,
  };
}

// -------------------------------------------------------------------------------------------------
// 1. Shape, bounds and compaction
// -------------------------------------------------------------------------------------------------

test('PR-T19: one packet carries the session, its recent turns, the ledger, the workspace and guidance', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts({
    jobs: [
      { jobId: 'job-active', title: 'review the patch', targetId: 'reviewer', cwd: '/Users/scott/project',
        executionStatus: 'working', inFlightAttemptIds: ['a1'], unresolvedAttemptIds: [], updatedAt: '2026-12-07T10:00:00.000Z' },
      { jobId: 'job-done', title: 'implement', targetId: 'worker', executionStatus: 'completed',
        inFlightAttemptIds: [], unresolvedAttemptIds: [], updatedAt: '2026-12-07T09:00:00.000Z',
        resultSummary: 'patched the gateway and the tests pass', gateStatus: 'passed', reviewStatus: 'accepted' },
    ],
    approvals: { pendingProcessRequests: 1, openTicketProposals: 2, activeTickets: 1,
      items: [{ kind: 'process_request', id: 'req-1', jobId: 'job-active', title: 'approve the tool', summary: 'needs a person' }] },
    inbox: [{ messageId: 'msg-1', direction: 'in', peerSessionId: 'session-peer', summary: 'are you done?',
      expectsReply: true, createdAt: '2026-12-07T10:05:00.000Z' }],
  }), { sessionsDirectory: f.sessionsDirectory, includeWorkspace: false, now: () => new Date('2026-12-07T11:00:00.000Z') });

  assert.equal(packet.schemaVersion, SESSION_HANDOFF_SCHEMA_VERSION);
  assert.equal(packet.generatedAt, '2026-12-07T11:00:00.000Z');
  assert.equal(packet.session.sessionId, SESSION_ID);
  assert.equal(packet.session.resolvedSessionId, SESSION_ID);
  assert.equal(packet.session.title, 'PR-T19 takeover fixture');
  assert.equal(packet.session.journalAvailable, true);
  assert.equal(packet.session.totalTurns, 4);
  assert.equal(packet.session.endState, 'quota_or_error', 'turn 4 ended with the quota error');
  assert.match(packet.session.endStateDetail!, /quota_exhausted/);
  assert.ok(packet.session.workspacePath?.endsWith('/project'), `workspace folds onto the main tree, got ${packet.session.workspacePath}`);

  // The default window is the LAST three turns, not the first three.
  assert.equal(packet.recentTurns.length, SESSION_HANDOFF_DEFAULT_TURNS);
  assert.deepEqual(packet.recentTurns.map(turn => turn.turnNo), [2, 3, 4]);
  assert.equal(packet.recentTurns[1]!.abortedOrError, 'canceled', 'an interrupted turn says why');
  assert.equal(packet.recentTurns[2]!.abortedOrError, 'error: quota_exhausted · monthly quota exhausted for group/deepseek-v4.1');

  // Ledger: one in flight, one terminal, both counts exact.
  assert.equal(packet.a2aLedger.available, true);
  assert.deepEqual(packet.a2aLedger.activeJobs.map(job => job.jobId), ['job-active']);
  assert.equal(packet.a2aLedger.activeJobs[0]!.cwd, '/Users/scott/project');
  assert.equal(packet.a2aLedger.recentTerminalJobs.length, 1);
  assert.equal(packet.a2aLedger.recentTerminalJobs[0]!.gateStatus, 'passed');
  assert.equal(packet.a2aLedger.pendingApprovals.pendingProcessRequests, 1);
  assert.equal(packet.a2aLedger.pendingApprovals.openTicketProposals, 2);
  assert.equal(packet.a2aLedger.pendingApprovals.items.length, 1);
  assert.equal(packet.a2aLedger.pendingInboxMessages.length, 1);
  assert.equal(packet.a2aLedger.pendingInboxMessages[0]!.direction, 'in');

  // Guidance is derived from the packet alone, so a caller can recompute it.
  assert.deepEqual(packet.takeoverGuidance, buildTakeoverGuidance(packet));
  assert.equal(packet.takeoverGuidance.suggestedOriginSessionId, SESSION_ID);
  assert.ok(packet.takeoverGuidance.blockers.some(text => /last turn ended in error/.test(text)));
  assert.ok(packet.takeoverGuidance.blockers.some(text => /still in flight/.test(text)));
  assert.ok(packet.takeoverGuidance.blockers.some(text => /waiting for a human/.test(text)));
  assert.ok(packet.takeoverGuidance.nextActions.some(text => /a2a_task_get/.test(text)));
});

test('PR-T19: the packet is compact — a real journal folds into a few thousand tokens, not a transcript', async t => {
  const f = await sessionsFixture(t);
  // Ten turns of real text: 10 × 400 chars of prompt + 10 × 400 of assistant text is the worst case the
  // contract allows, so the assertion below is a real bound and not a happy-path sample.
  const lines: string[] = [`${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE,
    cwd: '/Users/scott/project' })}\n`];
  let seq = 1;
  for (let turn = 1; turn <= 10; turn++) {
    lines.push(line('user/message', { content: [{ type: 'text', text: 'u'.repeat(2_000) }], source: { kind: 'user' } },
      BASE + turn * 10_000, seq++));
    lines.push(line('turn/start', { turn }, BASE + turn * 10_000 + 1, seq++));
    lines.push(line('assistant/message', { turn, step: 1, message: { role: 'assistant',
      content: [{ type: 'text', text: 'a'.repeat(20_000) }] } }, BASE + turn * 10_000 + 2, seq++));
    lines.push(line('turn/end', { turn, reason: { kind: 'completed' } }, BASE + turn * 10_000 + 3, seq++));
  }
  await f.writeJournal(SESSION_ID, lines.join(''));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false, recentTurns: SESSION_HANDOFF_MAX_TURNS,
  });
  assert.equal(packet.recentTurns.length, SESSION_HANDOFF_MAX_TURNS);
  for (const turn of packet.recentTurns) {
    assert.equal(turn.userText.length, SESSION_HANDOFF_TEXT_MAX_CHARS, 'the prompt is clipped to the documented cap');
    assert.equal(turn.assistantTail.length, SESSION_HANDOFF_TEXT_MAX_CHARS, 'the assistant tail is clipped too');
  }
  const serialized = JSON.stringify(packet);
  // A 20 KB transcript became a packet well under a 12 KB budget: the whole point of the format.
  assert.ok(serialized.length < 12_000, `the packet must stay compact, got ${serialized.length} bytes`);
  // And it kept the TAIL of the assistant message, which is what a resuming reader needs.
  assert.ok(packet.recentTurns[9]!.assistantTail.endsWith('a'.repeat(50)));
});

test('PR-T19: recentTurns and recentJobs are bounded, and 0 terminal jobs is a legal request', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const terminal = Array.from({ length: 30 }, (_, index) => ({
    jobId: `job-${index}`, title: `t${index}`, targetId: 'worker', executionStatus: 'completed',
    inFlightAttemptIds: [], unresolvedAttemptIds: [],
    updatedAt: new Date(Date.parse('2026-12-07T00:00:00.000Z') + index * 1_000).toISOString(),
  }));
  const many = await buildSessionHandoffPacket(SESSION_ID, facts({ jobs: terminal }), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false, recentJobs: SESSION_HANDOFF_MAX_JOBS,
  });
  assert.equal(many.a2aLedger.recentTerminalJobs.length, SESSION_HANDOFF_MAX_JOBS);
  // Newest first, deterministically.
  assert.equal(many.a2aLedger.recentTerminalJobs[0]!.jobId, 'job-29');

  const none = await buildSessionHandoffPacket(SESSION_ID, facts({ jobs: terminal }), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false, recentJobs: 0,
  });
  assert.deepEqual(none.a2aLedger.recentTerminalJobs, [], 'recentJobs=0 asks for none');

  // An out-of-range window is clamped by the builder (the route rejects it before this point).
  const clamped = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false, recentTurns: 999, recentJobs: 999,
  });
  assert.equal(clamped.recentTurns.length, 4, 'a 10-turn request returns the 4 turns the journal has');
});

test('PR-T19: a terminal job result summary is clipped, and a job with no result says nothing', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts({ jobs: [
    { jobId: 'j1', targetId: 'worker', executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: [],
      updatedAt: '2026-12-07T00:00:00.000Z', resultSummary: 'x'.repeat(5_000) },
    { jobId: 'j2', targetId: 'worker', executionStatus: 'failed', inFlightAttemptIds: [], unresolvedAttemptIds: [],
      updatedAt: '2026-12-07T00:00:01.000Z' },
  ] }), { sessionsDirectory: f.sessionsDirectory, includeWorkspace: false });
  const [newest, older] = packet.a2aLedger.recentTerminalJobs;
  assert.equal(newest!.jobId, 'j2', 'newest first');
  assert.equal('resultSummary' in newest!, false, 'an absent summary stays absent');
  assert.equal(older!.jobId, 'j1');
  assert.equal(older!.resultSummary!.length, SESSION_HANDOFF_RESULT_SUMMARY_MAX_CHARS);
});

// -------------------------------------------------------------------------------------------------
// 2. Read-only: the ledger, the telemetry sink and the manifest
// -------------------------------------------------------------------------------------------------

test('PR-T19: a handoff read changes neither the ledger, nor the telemetry sink, nor storage health', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway();
  seedJob(gateway, { originSessionId: SESSION_ID, title: 'in flight' });
  const sink = join(f.stateDirectory, 'telemetry-edges.jsonl');
  const sinkBefore = await import('node:fs/promises').then(fs => fs.readFile(sink, 'utf8')).catch(() => '');
  const ledgerBefore = JSON.stringify(gateway.ledger.snapshot());

  for (const path of [
    `/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`,
    `/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff?recentTurns=10&recentJobs=20`,
    `/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff?format=markdown`,
    `/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff?includeWorkspace=0`,
  ]) {
    assert.equal((await f.request(path)).status, 200, path);
  }
  // The in-process path must be just as pure.
  await gateway.workbenchSessionHandoff(SESSION_ID);

  assert.equal(await import('node:fs/promises').then(fs => fs.readFile(sink, 'utf8')).catch(() => ''), sinkBefore,
    'the telemetry sink gained no line');
  assert.equal(JSON.stringify(gateway.ledger.snapshot()), ledgerBefore, 'the ledger is byte-identical');
  assert.equal(gateway.storageHealthy, true);
});

test('PR-T19: the handoff route adds zero bytes to /manifest (no new /invoke method)', () => {
  const manifest = buildGatewayServiceManifest(36814);
  const bytes = Buffer.byteLength(JSON.stringify(manifest));
  assert.ok(bytes < 256 * 1024, `the manifest must stay under the 256 KiB red line, got ${bytes}`);
  assert.ok(bytes <= 252_777, `the manifest must stay within the session-alias baseline red line 252777, got ${bytes}`);
  // The route is HTTP + MCP only; nothing named "handoff" may become an RPC method.
  assert.equal(JSON.stringify(manifest).includes('session_handoff'), false,
    'the handoff packet must never be registered as an /invoke method');
});

// -------------------------------------------------------------------------------------------------
// 3. Privacy
// -------------------------------------------------------------------------------------------------

test('PR-T19: no credential, tool result or raw argument survives into the packet', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts({
    jobs: [{ jobId: 'j1', title: 'job', targetId: 'worker', executionStatus: 'completed',
      inFlightAttemptIds: [], unresolvedAttemptIds: [], updatedAt: '2026-12-07T00:00:00.000Z',
      resultSummary: `done; Authorization: Bearer ${BEARER_CANARY}` }],
    inbox: [{ messageId: 'm1', direction: 'in', peerSessionId: 'session-peer',
      summary: `api_key=${ENV_CANARY}`, expectsReply: true, createdAt: '2026-12-07T00:00:00.000Z' }],
  }), { sessionsDirectory: f.sessionsDirectory, includeWorkspace: false, recentTurns: SESSION_HANDOFF_MAX_TURNS });

  const serialized = JSON.stringify(packet);
  for (const canary of CREDENTIAL_CANARIES) {
    assert.equal(serialized.includes(canary), false, `the packet must not contain ${canary}`);
  }
  // Tool stdout and raw arguments are never in the model at all: only name + summary + status.
  for (const forbidden of ['"rawInput"', '"rawOutput"', '"result"', '"arguments"', '"content"']) {
    assert.equal(serialized.includes(forbidden), false, `the packet must not carry a ${forbidden} field`);
  }
  // The tool call itself IS summarised, so a takeover reader knows what ran.
  const turn1 = packet.recentTurns.find(turn => turn.turnNo === 1);
  assert.ok(turn1, 'turn 1 is inside a 10-turn window');
  const names = (turn1!.recentToolActions ?? []).map(action => action.name);
  assert.deepEqual(names, ['Read', 'update_steps', 'Bash']);
  assert.equal(turn1!.recentToolActions!.at(-1)!.status, 'failed', 'a failed tool call is reported as failed');
  assert.equal(turn1!.recentToolActions![0]!.summary, 'Read the plan', 'the declared summary wins over the raw path');
  assert.equal(turn1!.recentToolActions!.at(-1)!.summary, `cat .env # ${TOOL_ARG_CANARY}`,
    'with no declared summary the command line is used, and the tool RESULT is still never read');
});

test('PR-T19: an embedded credential inside prompt or assistant text is scrubbed, not clipped away', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('user/message', { content: [{ type: 'text',
      text: `use Authorization: Bearer ${BEARER_CANARY} and password=${ENV_CANARY} to deploy` }], source: { kind: 'user' } }, BASE + 1, 1),
    line('turn/start', { turn: 1 }, BASE + 2, 2),
    line('assistant/message', { turn: 1, step: 1, message: { role: 'assistant',
      content: [{ type: 'text', text: `I ran ${TOKEN_CANARY} against https://user:${COOKIE_CANARY}@example.com` }] } }, BASE + 3, 3),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 4, 4),
  ].join(''));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  const serialized = JSON.stringify(packet);
  for (const canary of [BEARER_CANARY, ENV_CANARY, TOKEN_CANARY, COOKIE_CANARY]) {
    assert.equal(serialized.includes(canary), false, `the packet must not contain ${canary}`);
  }
  // The surrounding prose is preserved so the turn is still readable.
  assert.match(packet.recentTurns[0]!.userText, /^use \[REDACTED\]/,
    `the prose is kept and the secret is replaced, got ${packet.recentTurns[0]!.userText}`);
  assert.match(packet.recentTurns[0]!.assistantTail, /^I ran \[REDACTED\] against https:\/\/\[REDACTED\]@example\.com$/,
    `the provider token and the URL authority are both scrubbed, got ${packet.recentTurns[0]!.assistantTail}`);
});

test('PR-T19: a control character in a title or a step cannot rewrite the packet structure', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('session/title', { title: 'a\u0000b\u001bc\nd' }, BASE + 1, 1),
    line('user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }, BASE + 2, 2),
    line('turn/start', { turn: 1 }, BASE + 3, 3),
    line('todo/write', { turn: 1, todos: [{ content: 'step\u0007one', status: 'pending' }] }, BASE + 4, 4),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 5, 5),
  ].join(''));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  assert.equal(packet.session.title, 'a b c d');
  assert.equal(packet.recentTurns[0]!.latestSteps![0]!.title, 'step one');
  // The Markdown form stays one line per fact.
  const markdown = formatSessionHandoffMarkdown(packet);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(markdown), false, 'no control characters in the Markdown');
});

test('PR-T19: a non-user source kind (an injected catalogue) is not reported as the coordinator prompt', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('user/message', { content: [{ type: 'text', text: 'CATALOGUE-OF-TOOLS-do-not-report' }], source: { kind: 'system' } }, BASE + 1, 1),
    line('turn/start', { turn: 1 }, BASE + 2, 2),
    line('user/message', { content: [{ type: 'text', text: 'the real prompt' }], source: { kind: 'user' } }, BASE + 3, 3),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 4, 4),
  ].join(''));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  assert.equal(packet.recentTurns[0]!.userText, 'the real prompt');
  assert.equal(JSON.stringify(packet).includes('CATALOGUE-OF-TOOLS'), false);
});

// -------------------------------------------------------------------------------------------------
// 4. Id normalization and traversal
// -------------------------------------------------------------------------------------------------

test('PR-T19: session-<uuid> and the bare <uuid> resolve to the same journal', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  assert.equal(resolveSessionHandoffId(UUID), SESSION_ID);
  assert.equal(resolveSessionHandoffId(SESSION_ID), SESSION_ID);
  assert.equal(bareSessionId(SESSION_ID), UUID);
  assert.equal(bareSessionId(UUID), UUID);
  assert.deepEqual(sessionIdCandidates(UUID), [UUID, SESSION_ID]);
  assert.deepEqual(sessionIdCandidates(SESSION_ID), [SESSION_ID, UUID]);

  for (const spelling of [SESSION_ID, UUID]) {
    const packet = await buildSessionHandoffPacket(spelling, facts(), {
      sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
    });
    assert.equal(packet.session.journalAvailable, true, `${spelling} must resolve`);
    assert.equal(packet.session.sessionId, spelling, 'the caller value is echoed verbatim');
    assert.equal(packet.session.resolvedSessionId, SESSION_ID, 'the canonical id is the on-disk directory name');
    assert.equal(packet.session.totalTurns, 4);
  }
});

test('PR-T19: an id with a separator, dot-dot or a control character never reaches the filesystem', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  // Plant a file the traversal would reach if validation ran after the join.
  await writeFile(join(f.root, 'secret.jsonl'), journalText());
  for (const hostile of ['../secret', '..', '.', 'a/b', 'a\\b', 'session-\u0000x', ' session-x', '-leading']) {
    assert.equal(isValidSessionId(hostile), false, `${hostile} must be invalid`);
    assert.deepEqual(sessionIdCandidates(hostile), [], `${hostile} must yield no path candidate`);
    const journal = await readSessionHandoffJournal(hostile, { sessionsDirectory: f.sessionsDirectory });
    assert.equal(journal.available, false);
    assert.equal(journal.reason, 'invalid_session_id');
    assert.deepEqual(journal.turns, []);
  }
});

// -------------------------------------------------------------------------------------------------
// 5. Fail-open journal reading
// -------------------------------------------------------------------------------------------------

test('PR-T19: a missing journal is an answer, not an error, and the ledger still answers', async t => {
  const f = await gatewayFixture(t, { withJournal: false });
  seedJob(f.gateway(), { originSessionId: SESSION_ID, title: 'still running' });
  const response = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`);
  assert.equal(response.status, 200, 'a missing local journal is a 200 with journalAvailable: false');
  const body = await response.json() as SessionHandoffPacket;
  assert.equal(body.session.journalAvailable, false);
  assert.equal(body.session.journalReason, 'session_not_found');
  assert.equal(body.session.endState, 'unknown');
  assert.deepEqual(body.recentTurns, []);
  assert.equal(body.a2aLedger.activeJobs.length, 1, 'the ledger is still readable');
  assert.ok(body.takeoverGuidance.blockers.some(text => /no readable journal/.test(text)));
});

test('PR-T19 M1: with no configured root, a cold-archived session is found in sessions-archive', async t => {
  // The exact regression M1 named: a session already moved to the cold archive must still hand off. The
  // old code fell back to `defaultSessionsDirectory()` = `<DSH_HOME>/sessions` only, so this answered
  // `journalAvailable: false` / "the transcript is not on this host" while `/timeline` read it fine.
  const root = await mkdtemp(join(tmpdir(), 'session-handoff-cold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archiveDir = join(root, 'sessions-archive');
  const directory = join(archiveDir, WORKSPACE, SESSION_ID);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.v4.jsonl'), journalText());

  const previousHome = process.env.DSH_HOME;
  const previousDir = process.env.DSH_SESSIONS_DIR;
  const previousArchive = process.env.DSH_SESSIONS_ARCHIVE_DIR;
  process.env.DSH_HOME = root;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.DSH_SESSIONS_ARCHIVE_DIR = archiveDir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousDir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previousDir;
    if (previousArchive === undefined) delete process.env.DSH_SESSIONS_ARCHIVE_DIR;
    else process.env.DSH_SESSIONS_ARCHIVE_DIR = previousArchive;
  });

  // NO sessionsDirectory: this is the host-wide path the route takes when unconfigured.
  const journal = await readSessionHandoffJournal(SESSION_ID);
  assert.equal(journal.available, true, `a cold-archived journal must be readable, got ${journal.reason}`);
  assert.equal(journal.totalTurns, 4);
  assert.equal(journal.endState, 'quota_or_error');

  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), { includeWorkspace: false, recentTurns: 4 });
  assert.equal(packet.session.journalAvailable, true, packet.session.journalReason);
  assert.equal(packet.session.totalTurns, 4);
  assert.equal(packet.recentTurns.length, 4, 'recentTurns are extracted from the archived journal');
  // The checklist and the tool calls survive the archive round trip too.
  const turn1 = packet.recentTurns.find(turn => turn.turnNo === 1);
  assert.deepEqual(turn1!.latestSteps!.map(step => step.status), ['completed', 'in_progress', 'pending']);
  assert.deepEqual(turn1!.recentToolActions!.map(action => action.name), ['Read', 'update_steps', 'Bash']);
});

test('PR-T19 M1: DSH_SESSIONS_DIR is honoured when no root is configured', async t => {
  // `defaultSessionsDirectory()` reads only DSH_HOME, so an operator who relocated the store with
  // DSH_SESSIONS_DIR got "not on this host" for a session sitting right there.
  const root = await mkdtemp(join(tmpdir(), 'session-handoff-dshenv-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const relocated = join(root, 'relocated-sessions');
  const directory = join(relocated, WORKSPACE, SESSION_ID);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.v4.jsonl'), journalText());

  const previousHome = process.env.DSH_HOME;
  const previousDir = process.env.DSH_SESSIONS_DIR;
  const previousArchive = process.env.DSH_SESSIONS_ARCHIVE_DIR;
  // DSH_HOME points somewhere with NO sessions, so only DSH_SESSIONS_DIR can satisfy the read.
  process.env.DSH_HOME = join(root, 'empty-home');
  process.env.DSH_SESSIONS_DIR = relocated;
  process.env.DSH_SESSIONS_ARCHIVE_DIR = join(root, 'empty-archive');
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousDir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previousDir;
    if (previousArchive === undefined) delete process.env.DSH_SESSIONS_ARCHIVE_DIR;
    else process.env.DSH_SESSIONS_ARCHIVE_DIR = previousArchive;
  });

  const journal = await readSessionHandoffJournal(SESSION_ID);
  assert.equal(journal.available, true, `DSH_SESSIONS_DIR must be honoured, got ${journal.reason}`);
  assert.equal(journal.totalTurns, 4);
});

test('PR-T19 M1: an explicit sessionsDirectory is honoured exclusively, never widened to the host', async t => {
  const f = await sessionsFixture(t);
  // The journal exists ONLY in the fixture root; the real host store is not consulted.
  await f.writeJournal(SESSION_ID, journalText());
  const pinned = await readSessionHandoffJournal(SESSION_ID, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(pinned.available, true);

  // A pinned directory that does NOT hold the session answers not-found, even though the host might.
  const empty = join(f.root, 'empty');
  await mkdir(empty, { recursive: true });
  const missing = await readSessionHandoffJournal(SESSION_ID, { sessionsDirectory: empty });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'session_not_found');
});

test('PR-T19 M1/S6: a decompression bomb is bounded by maxBytes instead of inflating without limit', async () => {
  // 175 compressed bytes expand to 5 MB of 'x'. Without a bound this is a memory amplification.
  const bomb = zstdCompressSync(Buffer.from(`{"type":"session"}\n${'x'.repeat(5_000_000)}`));
  assert.ok(bomb.length < 10_000, 'the fixture really is a small compressed payload');
  assert.throws(() => decodeJournalZstd(bomb, 64 * 1024), /exceeds the read budget/,
    'a frame over the budget must be refused, not inflated');
  // The same bytes decode fine when the budget genuinely allows them.
  assert.ok(decodeJournalZstd(bomb, 6_000_000).length > 5_000_000);
});

test('PR-T19 M1/S6: an over-budget journal is reported as file_too_large, never as corruption', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, multiFrameZstd(journalText(), 4), 'session.v4.jsonl.zstd');
  // A budget far below the journal's inflated size: the answer is a SIZE, not `session_unreadable`.
  const journal = await readSessionHandoffJournal(SESSION_ID, { sessionsDirectory: f.sessionsDirectory, maxBytes: 1024 });
  assert.equal(journal.available, false);
  assert.equal(journal.reason, 'file_too_large');
});

test('PR-T19: a multi-frame .jsonl.zstd journal is decoded frame by frame, never just the first', async t => {
  const f = await sessionsFixture(t);
  const text = journalText();
  const buffer = multiFrameZstd(text, 8);
  await f.writeJournal(SESSION_ID, buffer, 'session.v4.jsonl.zstd');

  // Falsifiability: Node's zstdDecompressSync alone stops after the FIRST frame, which would report one
  // turn. The walker must report all four.
  const decoded = decodeJournalZstd(buffer);
  assert.equal(decoded.split('\n').filter(Boolean).length, text.split('\n').filter(Boolean).length,
    'every frame was decompressed exactly once');

  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  assert.equal(packet.session.journalAvailable, true, packet.session.journalReason);
  assert.equal(packet.session.totalTurns, 4);
  assert.equal(packet.session.endState, 'quota_or_error');
});

test('PR-T19: an oversized journal is reported by size, never parsed', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const journal = await readSessionHandoffJournal(SESSION_ID, { sessionsDirectory: f.sessionsDirectory, maxBytes: 16 });
  assert.equal(journal.available, false);
  assert.equal(journal.reason, 'file_too_large');
  assert.equal(SESSION_HANDOFF_JOURNAL_MAX_BYTES, 32 * 1024 * 1024, 'the documented default is 32 MiB');
});

test('PR-T19: a corrupt or empty journal degrades to a reason instead of throwing', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal('session-aaaaaaaa-1111-2222-3333-444455556666', 'not json at all\n{{{\n');
  const corrupt = await readSessionHandoffJournal('session-aaaaaaaa-1111-2222-3333-444455556666',
    { sessionsDirectory: f.sessionsDirectory });
  assert.equal(corrupt.available, false);
  assert.equal(corrupt.reason, 'session_has_no_turns');

  await f.writeJournal('session-bbbbbbbb-1111-2222-3333-444455556666', Buffer.from([0x00, 0x01, 0x02, 0x03]),
    'session.v4.jsonl.zstd');
  const garbage = await readSessionHandoffJournal('session-bbbbbbbb-1111-2222-3333-444455556666',
    { sessionsDirectory: f.sessionsDirectory });
  assert.equal(garbage.available, false, 'garbage bytes are not a journal');

  // A journal that only holds a session header has no turns to resume from.
  await f.writeJournal('session-cccccccc-1111-2222-3333-444455556666',
    `${JSON.stringify({ type: 'session', version: 4, id: 'session-cccccccc-1111-2222-3333-444455556666', createdAt: BASE })}\n`);
  const headerOnly = await readSessionHandoffJournal('session-cccccccc-1111-2222-3333-444455556666',
    { sessionsDirectory: f.sessionsDirectory });
  assert.equal(headerOnly.available, false);
  assert.equal(headerOnly.reason, 'session_has_no_turns');
});

test('PR-T19: a symlinked session directory is refused, so a link cannot walk the reader out of the store', async t => {
  const f = await sessionsFixture(t);
  // A real journal OUTSIDE the sessions root, and a symlink inside it that points at the outside dir.
  const outside = join(f.root, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'session.v4.jsonl'), journalText());
  const linked = join(f.sessionsDirectory, WORKSPACE);
  await mkdir(linked, { recursive: true });
  const escapeId = 'session-dddddddd-1111-2222-3333-444455556666';
  symlinkSync(outside, join(linked, escapeId));
  const journal = await readSessionHandoffJournal(escapeId, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(journal.available, false, 'a symlinked session directory must not be followed');
  assert.equal(journal.reason, 'session_not_found');
});

test('PR-T19: a journal with a prompt but no turn still answers, with endState working', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('user/message', { content: [{ type: 'text', text: 'start here' }], source: { kind: 'user' } }, BASE + 1, 1),
  ].join(''));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  assert.equal(packet.session.totalTurns, 1, 'the prompt opens turn 1 even without a turn/start');
  assert.equal(packet.recentTurns[0]!.userText, 'start here');
  assert.equal(packet.session.endState, 'working', 'a turn that never ended is still working');
  assert.ok(packet.takeoverGuidance.blockers.some(text => /has not ended/.test(text)));
});

test('PR-T19: an unread ledger is reported as unread, never as an empty one', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const packet = await buildSessionHandoffPacket(SESSION_ID, emptySessionHandoffFacts('no_workbench_token'),
    { sessionsDirectory: f.sessionsDirectory, includeWorkspace: false });
  assert.equal(packet.a2aLedger.available, false);
  assert.equal(packet.a2aLedger.reason, 'no_workbench_token');
  assert.deepEqual(packet.a2aLedger.activeJobs, []);
  assert.ok(packet.takeoverGuidance.blockers.some(text => /ledger was not read/.test(text)),
    'the guidance must not let a reader believe nothing is in flight');
  assert.match(formatSessionHandoffMarkdown(packet), /not read \(no_workbench_token\)/);
});

// -------------------------------------------------------------------------------------------------
// 6. End state derivation
// -------------------------------------------------------------------------------------------------

test('PR-T19: endState distinguishes completed / quota_or_error / interrupted / working / unknown', () => {
  const cases: Array<{ reason: unknown; state: string; detail?: RegExp }> = [
    { reason: { kind: 'completed' }, state: 'completed' },
    { reason: { kind: 'error', error: { code: 'quota_exhausted', message: 'no quota' } }, state: 'quota_or_error', detail: /quota_exhausted/ },
    { reason: { kind: 'max-tokens' }, state: 'quota_or_error', detail: /max-tokens/ },
    { reason: { kind: 'canceled' }, state: 'interrupted', detail: /canceled/ },
    { reason: { kind: 'interrupted' }, state: 'interrupted', detail: /interrupted/ },
    { reason: { kind: 'aborted' }, state: 'interrupted', detail: /aborted/ },
    { reason: undefined, state: 'working' },
  ];
  for (const [index, entry] of cases.entries()) {
    const text = [
      `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
      line('turn/start', { turn: 1 }, BASE + index * 10, 1),
      line('turn/end', { turn: 1, ...(entry.reason === undefined ? {} : { reason: entry.reason }) }, BASE + index * 10 + 1, 2),
    ].join('');
    const parsed = parseSessionHandoffJournal(text, 3);
    assert.equal(parsed.endState, entry.state, `reason ${JSON.stringify(entry.reason)}`);
    if (entry.detail) assert.match(parsed.endStateDetail ?? '', entry.detail);
    else assert.equal(parsed.endStateDetail, undefined);
  }
  // No journal at all is `unknown`, not `completed`.
  assert.equal(parseSessionHandoffJournal('', 3).endState, 'unknown');
});

test('PR-T19: an out-of-range reason kind is bounded and never echoed as free text', () => {
  const text = [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('turn/start', { turn: 1 }, BASE + 1, 1),
    line('turn/end', { turn: 1, reason: { kind: `x${'y'.repeat(500)}` } }, BASE + 2, 2),
  ].join('');
  const parsed = parseSessionHandoffJournal(text, 3);
  assert.equal(parsed.endState, 'interrupted');
  assert.ok((parsed.endStateDetail ?? '').length <= 200, `the detail must be bounded, got ${parsed.endStateDetail?.length}`);
});

// -------------------------------------------------------------------------------------------------
// 7. The HTTP route contract
// -------------------------------------------------------------------------------------------------

test('PR-T19: the handoff route answers 200 / 400 / 401 / 405 and rejects unknown parameters', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const base = `/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`;
  assert.equal((await f.request(base)).status, 200);
  assert.equal((await f.request(base, {}, null)).status, 401, 'no credential is 401');
  assert.equal((await f.request(base, {}, 'wrong-token')).status, 401);
  assert.equal((await f.request(base, { method: 'POST', body: '{}' })).status, 405, 'the route is GET only');

  for (const query of ['?recentTurns=0', '?recentTurns=11', '?recentTurns=abc', '?recentTurns=',
    '?recentJobs=-1', '?recentJobs=21', '?unknown=1', '?format=xml', '?includeWorkspace=maybe']) {
    assert.equal((await f.request(`${base}${query}`)).status, 400, `${query} must be a 400, never a silent default`);
  }
  // The documented bounds are accepted.
  for (const query of ['?recentTurns=1', '?recentTurns=10', '?recentJobs=0', '?recentJobs=20',
    '?includeWorkspace=0', '?includeWorkspace=1', '?includeWorkspace=true', '?format=json']) {
    assert.equal((await f.request(`${base}${query}`)).status, 200, `${query} must be accepted`);
  }
});

test('PR-T19: an invalid sessionId is a 400 before any filesystem access', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  // `..` and `.` are collapsed by the URL parser before routing, so a request for them is a different
  // path entirely (404), not a session id. The shapes below DO reach the route and must be refused there.
  for (const hostile of ['a%2Fb', 'a%5Cb', 'session-%00x', 'a%2E%2Eb']) {
    const response = await f.request(`/workbench/telemetry/sessions/${hostile}/handoff`);
    assert.equal(response.status, 400, `${hostile} must be a 400`);
    assert.equal((await response.json() as { error: string }).error, 'invalid_session_id');
  }
  // A malformed percent-encoding is a 400, not a 404.
  assert.equal((await f.request('/workbench/telemetry/sessions/%E0%A4%A/handoff')).status, 400);
  // A path with more than one segment under the prefix is not a session route.
  assert.equal((await f.request('/workbench/telemetry/sessions/a/b/handoff')).status, 400);
  // An unknown suffix under the prefix is a 404, not a handoff.
  assert.equal((await f.request(`/workbench/telemetry/sessions/${SESSION_ID}/nope`)).status, 404);
});

test('PR-T19: format=markdown is served as text/markdown and carries the same facts', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const response = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff?format=markdown`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/markdown; charset=utf-8$/);
  const markdown = await response.text();
  assert.match(markdown, new RegExp(`^# Session handoff · ${SESSION_ID}$`, 'm'));
  assert.match(markdown, /## Recent turns/);
  assert.match(markdown, /## A2A ledger/);
  assert.match(markdown, /## Takeover guidance/);
  assert.match(markdown, /end state: quota_or_error/);
  // JSON stays the default, so the page and a programmatic caller share one contract.
  const json = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`);
  assert.match(json.headers.get('content-type') ?? '', /^application\/json$/);
});

test('PR-T19: the gateway wires real ledger facts — an in-flight job, its cwd and its child session', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway();
  const active = seedJob(gateway, { originSessionId: SESSION_ID, title: 'still running',
    cwd: '/Users/scott/project', sessionId: 'session-child-1' });
  seedJob(gateway, { originSessionId: SESSION_ID, title: 'finished', status: 'completed',
    resultSummary: 'all tests pass' });
  // A job owned by a DIFFERENT session must never appear in this packet.
  seedJob(gateway, { originSessionId: 'session-other', title: 'not mine' });

  const packet = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`)
    .then(response => response.json()) as SessionHandoffPacket;
  assert.deepEqual(packet.a2aLedger.activeJobs.map(job => job.jobId), [active.jobId]);
  assert.equal(packet.a2aLedger.activeJobs[0]!.cwd, '/Users/scott/project');
  assert.equal(packet.a2aLedger.activeJobs[0]!.childSessionId, 'session-child-1');
  assert.equal(packet.a2aLedger.recentTerminalJobs.length, 1);
  assert.equal(packet.a2aLedger.recentTerminalJobs[0]!.title, 'finished');
  assert.equal(packet.a2aLedger.recentTerminalJobs[0]!.resultSummary, 'all tests pass');
  assert.equal(JSON.stringify(packet).includes('not mine'), false, 'another session’s job is out of scope');
});

test('PR-T19 M2: an unreadable delivery store is reported, never rendered as an empty inbox', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway();
  seedJob(gateway, { originSessionId: SESSION_ID, title: 'in flight' });
  // The exact M2 scenario: `inbox()` throws (closed or unhealthy store). The old code swallowed it and
  // still reported `available: true` with `pendingInboxMessages: []` — "nothing is waiting for you" when
  // the truth is "we could not look".
  const original = gateway.sessions.inbox.bind(gateway.sessions);
  gateway.sessions.inbox = () => { throw new Error('Session delivery storage is unavailable'); };
  t.after(() => { gateway.sessions.inbox = original; });

  const response = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`);
  assert.equal(response.status, 200, 'an unreadable section must not fail the whole request');
  const packet = await response.json() as SessionHandoffPacket;
  assert.equal(packet.a2aLedger.available, false, 'the packet must admit the ledger was not fully read');
  assert.equal(packet.a2aLedger.reason, 'inbox_unavailable');
  assert.deepEqual(packet.a2aLedger.pendingInboxMessages, []);
  // The other two reads still succeeded, so the in-flight job is still reported.
  assert.equal(packet.a2aLedger.activeJobs.length, 1);
  // And the warning is loud in BOTH renderings.
  assert.ok(packet.takeoverGuidance.blockers.some(text => /ledger was not read \(inbox_unavailable\)/.test(text)),
    `guidance must warn, got ${JSON.stringify(packet.takeoverGuidance.blockers)}`);
  const markdown = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff?format=markdown`)
    .then(res => res.text());
  assert.match(markdown, /not read \(inbox_unavailable\)/);
  assert.match(markdown, /NOT "nothing in flight"/);
});

test('PR-T19 M2: an approvals read failure and a ledger read failure each name their own reason', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway();
  seedJob(gateway, { originSessionId: SESSION_ID, title: 'in flight' });

  const originalApprovals = gateway.pendingApprovals.bind(gateway);
  gateway.pendingApprovals = () => { throw new Error('process request store is unreadable'); };
  t.after(() => { gateway.pendingApprovals = originalApprovals; });
  const approvalsDown = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`)
    .then(response => response.json()) as SessionHandoffPacket;
  assert.equal(approvalsDown.a2aLedger.available, false);
  assert.equal(approvalsDown.a2aLedger.reason, 'approvals_unavailable');
  gateway.pendingApprovals = originalApprovals;

  const originalState = gateway.ledger.readonlyState.bind(gateway.ledger);
  gateway.ledger.readonlyState = () => { throw new Error('ledger storage is unreadable'); };
  t.after(() => { gateway.ledger.readonlyState = originalState; });
  const ledgerDown = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`)
    .then(response => response.json()) as SessionHandoffPacket;
  assert.equal(ledgerDown.a2aLedger.available, false);
  assert.equal(ledgerDown.a2aLedger.reason, 'ledger_unavailable');
  assert.deepEqual(ledgerDown.a2aLedger.activeJobs, []);
});

test('PR-T19 M3: session-<uuid> and the bare <uuid> return identical, non-empty ledger sections', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway();
  // Everything is recorded under the BARE uuid — the spelling a caller may well not use, because this
  // very packet recommends `session-<uuid>` as `suggestedOriginSessionId`.
  const active = seedJob(gateway, { originSessionId: UUID, title: 'bare-uuid job' });
  await gateway.openProcessRequest(active.jobId, {
    jobId: active.jobId, attemptId: active.attemptId, sessionId: UUID,
    kind: 'permission', toolTitle: 'Bash', toolDetail: 'run the tests',
  });
  // A waiting cross-session message, recorded under the BARE uuid only. Stubbing `inbox` is deliberate:
  // it lets the fixture answer for one spelling and be empty for the other, which is exactly the skew
  // M3 is about, and it also proves the gateway queries EVERY candidate rather than only the first.
  const originalInbox = gateway.sessions.inbox.bind(gateway.sessions);
  const asked: string[] = [];
  gateway.sessions.inbox = ((input: { sessionId: string }) => {
    asked.push(input.sessionId);
    if (input.sessionId !== UUID) return { items: [], total: 0, hasMore: false };
    return { items: [{
      messageId: 'msg-m3-1', lastMessageId: 'msg-m3-1', threadId: 'msg-m3-1', direction: 'received',
      fromSessionId: 'session-peer', toSessionId: UUID, toHost: 'dsh-local',
      createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z',
      expectsReply: true, pending: true, deliveryStatus: 'accepted', replyState: 'awaiting_reply',
      replyCount: 0, summary: 'check in',
    }], total: 1, hasMore: false };
  }) as typeof gateway.sessions.inbox;
  t.after(() => { gateway.sessions.inbox = originalInbox; });

  const prefixed = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/handoff`)
    .then(response => response.json()) as SessionHandoffPacket;
  const bare = await f.request(`/workbench/telemetry/sessions/${encodeURIComponent(UUID)}/handoff`)
    .then(response => response.json()) as SessionHandoffPacket;

  for (const [label, packet] of [['prefixed', prefixed], ['bare', bare]] as const) {
    assert.deepEqual(packet.a2aLedger.activeJobs.map(job => job.jobId), [active.jobId], `${label}: the in-flight job is found`);
    assert.equal(packet.a2aLedger.pendingApprovals.pendingProcessRequests, 1, `${label}: the process request is found`);
    assert.equal(packet.a2aLedger.pendingApprovals.items.length, 1, `${label}: and its item is listed`);
    assert.equal(packet.a2aLedger.pendingInboxMessages.length, 1, `${label}: the waiting message is found`);
  }
  // The three sections agree across the two spellings, which is the whole point of M3.
  assert.deepEqual(prefixed.a2aLedger.activeJobs, bare.a2aLedger.activeJobs);
  assert.deepEqual(prefixed.a2aLedger.pendingApprovals, bare.a2aLedger.pendingApprovals);
  assert.deepEqual(prefixed.a2aLedger.pendingInboxMessages, bare.a2aLedger.pendingInboxMessages);
  assert.equal(prefixed.a2aLedger.available, true);
  assert.equal(bare.a2aLedger.available, true);
  // Both candidate spellings were queried, and the one thread was still counted exactly once.
  assert.ok(asked.includes(UUID) && asked.includes(SESSION_ID),
    `the inbox must be queried for every candidate spelling, asked ${JSON.stringify([...new Set(asked)])}`);
  assert.equal(prefixed.a2aLedger.pendingInboxMessages.filter(m => m.messageId === 'msg-m3-1').length, 1,
    'a message found under two spellings is deduped by messageId');
});

test('PR-T19 S1: a credential inside an A2A job title is scrubbed, on both lists', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts({ jobs: [
    { jobId: 'j-active', title: `review with token=${ENV_CANARY}`, targetId: 'worker', executionStatus: 'working',
      inFlightAttemptIds: ['a'], unresolvedAttemptIds: [], updatedAt: '2026-12-07T00:00:01.000Z' },
    { jobId: 'j-done', title: `finished with api_key=${COOKIE_CANARY}`, targetId: 'worker', executionStatus: 'completed',
      inFlightAttemptIds: [], unresolvedAttemptIds: [], updatedAt: '2026-12-07T00:00:00.000Z' },
  ] }), { sessionsDirectory: f.sessionsDirectory, includeWorkspace: false });
  const serialized = JSON.stringify(packet);
  for (const canary of [ENV_CANARY, COOKIE_CANARY]) {
    assert.equal(serialized.includes(canary), false, `a job title must not leak ${canary}`);
  }
  assert.match(packet.a2aLedger.activeJobs[0]!.title!, /^review with token=\[REDACTED\]$/);
  assert.match(packet.a2aLedger.recentTerminalJobs[0]!.title!, /^finished with api_key=\[REDACTED\]$/);
});

test('PR-T19 S2: in-flight jobs are capped, and the true total is still reported', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const many = Array.from({ length: 35 }, (_, index) => ({
    jobId: `j-${String(index).padStart(2, '0')}`, title: `job ${index}`, targetId: 'worker',
    executionStatus: 'working', inFlightAttemptIds: ['a'], unresolvedAttemptIds: [],
    updatedAt: new Date(Date.parse('2026-12-07T00:00:00.000Z') + index * 1_000).toISOString(),
  }));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts({ jobs: many }), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  assert.equal(packet.a2aLedger.activeJobs.length, SESSION_HANDOFF_MAX_ACTIVE_JOBS, 'the list is bounded');
  assert.equal(packet.a2aLedger.activeJobTotal, 35, 'the true total is still reported');
  // Newest first, so the newest survive truncation.
  assert.equal(packet.a2aLedger.activeJobs[0]!.jobId, 'j-34');
  assert.ok(packet.takeoverGuidance.blockers.some(text => /35 A2A job\(s\) still in flight \(showing the newest 20\)/.test(text)),
    `guidance must state the true total, got ${JSON.stringify(packet.takeoverGuidance.blockers)}`);
});

test('PR-T19 S3: the workspace collector clamps its own maxWorktrees', async () => {
  // The collector is exported, so it must not trust a caller-supplied number.
  const { execFileSync } = await import('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'session-handoff-clamp-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init'],
      { cwd: root, stdio: 'pipe' });
    // 999 is above the documented ceiling; the collector must still behave (and not throw).
    const state = await collectWorkspaceLiveState(root, { timeoutMs: 5_000, maxWorktrees: 999 });
    assert.equal(state.available, true, state.reason);
    assert.equal(state.worktrees.length, 1);
    assert.equal(typeof state.worktrees[0]!.dirtyCount, 'number');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------------------------------------------
// 8. Workspace live state
// -------------------------------------------------------------------------------------------------

test('PR-T19: the workspace probe runs only read-only git commands and reports branches and dirty counts', async t => {
  const f = await sessionsFixture(t);
  // A real repository, so the probe is exercised against real `git worktree list --porcelain`.
  const repo = join(f.root, 'repo');
  await mkdir(repo, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
  git(['init', '-q', '-b', 'main']);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init']);
  await writeFile(join(repo, 'dirty.txt'), 'uncommitted');

  const state = await collectWorkspaceLiveState(repo, { timeoutMs: 5_000, maxWorktrees: 4 });
  assert.equal(state.available, true, state.reason);
  // git reports the realpath: on macOS `/var` is a symlink to `/private/var`, so compare resolved paths.
  assert.equal(state.repoRoot, realpathSync(repo));
  assert.equal(state.headBranch, 'main');
  assert.match(state.headSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(state.worktrees.length, 1);
  assert.equal(state.worktrees[0]!.dirtyCount, 1, 'one untracked file is one dirty entry');
  // The commit count is unchanged: nothing in the probe wrote to the repository.
  assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  assert.equal(git(['status', '--porcelain']).trim(), '?? dirty.txt', 'the probe did not stage or clean anything');
});

test('PR-T19: a workspace that is not a repository, or has no git, degrades to a reason', async t => {
  const f = await sessionsFixture(t);
  const notRepo = join(f.root, 'plain');
  await mkdir(notRepo, { recursive: true });
  const state = await collectWorkspaceLiveState(notRepo, { timeoutMs: 5_000, maxWorktrees: 4 });
  assert.equal(state.available, false);
  assert.ok(['git_unavailable', 'not_a_repository'].includes(state.reason!), `got ${state.reason}`);
  assert.deepEqual(state.worktrees, []);
});

test('PR-T19: includeWorkspace=0 spawns no git probe, and an injected collector is used verbatim', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const withoutWorkspace = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory, includeWorkspace: false,
  });
  assert.equal('workspaceLiveState' in withoutWorkspace, false, 'the section is absent, not empty');

  let calls = 0;
  const stub: SessionHandoffWorkspace = { available: true, repoRoot: '/repo', headBranch: 'feat/x',
    headSha: 'a'.repeat(40), worktrees: [{ path: '/repo', branch: 'feat/x', dirtyCount: 2 }] };
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory,
    workspaceCollector: async () => { calls += 1; return stub; },
  });
  assert.equal(calls, 1);
  assert.deepEqual(packet.workspaceLiveState, stub);
  assert.ok(packet.takeoverGuidance.blockers.some(text => /uncommitted changes/.test(text)));
  assert.match(formatSessionHandoffMarkdown(packet), /2 dirty/);

  // A collector that throws must not fail the packet.
  const failed = await buildSessionHandoffPacket(SESSION_ID, facts(), {
    sessionsDirectory: f.sessionsDirectory,
    workspaceCollector: async () => { throw new Error('boom'); },
  });
  assert.deepEqual(failed.workspaceLiveState, { available: false, reason: 'probe_failed', worktrees: [] });
});

test('PR-T19: a journal with no cwd reports the workspace as unknown instead of guessing', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE })}\n`,
    line('turn/start', { turn: 1 }, BASE + 1, 1),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 2, 2),
  ].join(''));
  const packet = await buildSessionHandoffPacket(SESSION_ID, facts(), { sessionsDirectory: f.sessionsDirectory });
  assert.equal('workspacePath' in packet.session, false);
  assert.deepEqual(packet.workspaceLiveState, { available: false, reason: 'no_workspace', worktrees: [] });
});

// -------------------------------------------------------------------------------------------------
// 9. Pure helpers
// -------------------------------------------------------------------------------------------------

test('PR-T19: isHandoffActiveJob covers in-flight, unresolved and non-terminal statuses', () => {
  const base = { jobId: 'j', targetId: 't', updatedAt: '2026-12-07T00:00:00.000Z' };
  assert.equal(isHandoffActiveJob({ ...base, executionStatus: 'working', inFlightAttemptIds: [], unresolvedAttemptIds: [] }), true);
  assert.equal(isHandoffActiveJob({ ...base, executionStatus: 'submitted', inFlightAttemptIds: [], unresolvedAttemptIds: [] }), true);
  assert.equal(isHandoffActiveJob({ ...base, executionStatus: 'completed', inFlightAttemptIds: ['a'], unresolvedAttemptIds: [] }), true,
    'an in-flight attempt wins over a terminal status');
  assert.equal(isHandoffActiveJob({ ...base, executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: ['a'] }), true);
  assert.equal(isHandoffActiveJob({ ...base, executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: [] }), false);
  assert.equal(isHandoffActiveJob({ ...base, executionStatus: 'canceled', inFlightAttemptIds: [], unresolvedAttemptIds: [] }), false);
});

test('PR-T19: tool actions are capped and ordered, and only settled calls are reported', () => {
  const lines = [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('turn/start', { turn: 1 }, BASE + 1, 1),
  ];
  // 12 settled calls plus 2 still running: only the newest 8 settled ones survive, in order.
  for (let index = 0; index < 12; index++) {
    lines.push(line('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
      { type: 'text', text: '', acpTool: acpToolSnapshot({ sequence: index, name: `tool-${index}`,
        status: 'completed', rawInput: { toolSummary: `did ${index}` }, toolCallId: `c-${index}` }) },
    ] } }, BASE + 2 + index, 2 + index));
  }
  for (let index = 12; index < 14; index++) {
    lines.push(line('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
      { type: 'text', text: '', acpTool: acpToolSnapshot({ sequence: index, name: `tool-${index}`,
        status: 'in_progress', rawInput: { toolSummary: `doing ${index}` }, toolCallId: `c-${index}` }) },
    ] } }, BASE + 20 + index, 20 + index));
  }
  lines.push(line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 40, 40));
  const parsed = parseSessionHandoffJournal(lines.join(''), 3);
  const actions = parsed.turns[0]!.recentToolActions!;
  assert.equal(actions.length, SESSION_HANDOFF_TOOL_ACTIONS_MAX);
  assert.deepEqual(actions.map(action => action.name),
    ['tool-4', 'tool-5', 'tool-6', 'tool-7', 'tool-8', 'tool-9', 'tool-10', 'tool-11'],
    'the newest settled calls, in call order');
  assert.equal(actions.some(action => action.name.startsWith('tool-12')), false, 'an unfinished call is not reported');
});

test('PR-T19: a settled snapshot supersedes its earlier in-progress one for the same call', () => {
  const text = [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: BASE, cwd: '/Users/scott/project' })}\n`,
    line('turn/start', { turn: 1 }, BASE + 1, 1),
    // DSH replays the live prefix before the settled content; the settled one must win.
    line('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
      { type: 'text', text: '', acpTool: acpToolSnapshot({ sequence: 9, name: 'Bash', status: 'completed',
        rawInput: { toolSummary: 'settled' }, toolCallId: 'same-call' }) },
    ] } }, BASE + 2, 2),
    line('assistant/attempt', { turn: 1, step: 1, stream: [
      { type: 'chunk', chunk: { block: { type: 'text', text: '',
        acpTool: acpToolSnapshot({ sequence: 2, name: 'Bash', status: 'in_progress',
          rawInput: { toolSummary: 'stale' }, toolCallId: 'same-call' }) } } },
    ] }, BASE + 3, 3),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 4, 4),
  ].join('');
  const actions = parseSessionHandoffJournal(text, 3).turns[0]!.recentToolActions!;
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.summary, 'settled');
  assert.equal(actions[0]!.status, 'completed');
});

// -------------------------------------------------------------------------------------------------
// 10. The MCP tool
// -------------------------------------------------------------------------------------------------

test('PR-T19: the MCP tool lists a2a_session_handoff and returns the packet end to end', { timeout: 30_000 }, async t => {
  const f = await gatewayFixture(t);
  seedJob(f.gateway(), { originSessionId: SESSION_ID, title: 'in flight' });
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: f.url, workbenchToken: token });
  const list = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = (list?.result as { tools: { name: string }[] }).tools;
  assert.ok(tools.some(tool => tool.name === 'a2a_session_handoff'), 'the tool is registered');

  const result = await mcp.invokeTool('a2a_session_handoff', { sessionId: SESSION_ID });
  assert.ok(!result.isError, result.content[0]?.text);
  const packet = result.structuredContent as unknown as SessionHandoffPacket;
  assert.equal(packet.schemaVersion, SESSION_HANDOFF_SCHEMA_VERSION);
  assert.equal(packet.session.resolvedSessionId, SESSION_ID);
  assert.equal(packet.a2aLedger.activeJobs.length, 1);
  assert.equal(packet.a2aLedger.available, true, 'the credential let the tool read the ledger');

  // Markdown comes back as text, not as a JSON string containing text.
  const markdown = await mcp.invokeTool('a2a_session_handoff', { sessionId: SESSION_ID, format: 'markdown' });
  assert.ok(!markdown.isError);
  assert.match(markdown.content[0]!.text, /^# Session handoff · /);
  assert.equal(markdown.structuredContent, undefined, 'the Markdown form carries no duplicate JSON payload');

  // A bound-parameter violation is refused by the schema, not silently clamped.
  const bad = await mcp.invokeTool('a2a_session_handoff', { sessionId: SESSION_ID, recentTurns: 50 });
  assert.equal(bad.isError, true);
});

test('PR-T19 S4: an explicit originSessionId beats a configured default host session', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = f.root;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  // The process has a default host session configured; an explicit `originSessionId` must still win.
  // The old order (host default before originSessionId) described the WRONG session whenever an operator
  // had A2A_DEFAULT_HOST_SESSION_ID set — the packet looked authoritative and was about someone else.
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:1', workbenchToken: '',
    defaultHostSessionId: 'session-someone-else', defaultOriginSessionId: 'session-someone-else',
  });
  const explicitOrigin = await mcp.invokeTool('a2a_session_handoff', { originSessionId: UUID });
  assert.ok(!explicitOrigin.isError, explicitOrigin.content[0]?.text);
  assert.equal((explicitOrigin.structuredContent as unknown as SessionHandoffPacket).session.sessionId, UUID,
    'the explicit originSessionId wins over the configured default');

  // `sessionId` outranks `originSessionId`, and the configured default is the last resort.
  const explicitSession = await mcp.invokeTool('a2a_session_handoff', { sessionId: SESSION_ID, originSessionId: 'session-other' });
  assert.equal((explicitSession.structuredContent as unknown as SessionHandoffPacket).session.sessionId, SESSION_ID);
  const fromDefault = await mcp.invokeTool('a2a_session_handoff', {});
  assert.equal((fromDefault.structuredContent as unknown as SessionHandoffPacket).session.sessionId, 'session-someone-else');
});

test('PR-T19: without a workbench token the MCP tool still answers and says the ledger was not read', async t => {
  const f = await sessionsFixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  // Point the handler at the fixture's own sessions root through the DSH env the module reads.
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = f.root;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: 'http://127.0.0.1:1', workbenchToken: '' });
  const result = await mcp.invokeTool('a2a_session_handoff', { sessionId: UUID });
  assert.ok(!result.isError, result.content[0]?.text);
  const packet = result.structuredContent as unknown as SessionHandoffPacket;
  assert.equal(packet.session.journalAvailable, true, 'the local journal is still readable without a token');
  assert.equal(packet.session.sessionId, UUID);
  assert.equal(packet.a2aLedger.available, false);
  assert.equal(packet.a2aLedger.reason, 'no_workbench_token');
});
