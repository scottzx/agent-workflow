/**
 * PR-T5: the read-only coordinator-session turn timeline.
 *
 * Two properties are load-bearing and both are asserted here against the REAL filesystem and the REAL
 * zstd codec (no mocks):
 *
 *   1. PRIVACY. The DSH journal is a full transcript. The parser must read structured metadata ONLY, so
 *      the tests plant canaries in `user/message` bodies, assistant text, tool arguments, tool results
 *      and `.env`-shaped records, then scan the ENTIRE serialized answer for them. A hit is a failure.
 *
 *   2. FAIL-OPEN + TRAVERSAL. A missing, oversized, corrupt or non-zstd journal must answer
 *      `available: false`, and a `sessionId` carrying a separator, `..` or a control character must be a
 *      400 from the route — before any filesystem access happens.
 *
 * Falsifiability: the `.zstd` cases use a MULTI-FRAME journal, because DSH appends one zstd frame per
 * flush. A single `zstdDecompressSync` call decodes only the first frame (the `session` header), which is
 * exactly the bug this test would catch if the walk were dropped.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  buildSessionTimeline, decompressZstdFrames, isValidSessionId, locateSessionJournals,
  mergeSessionTimelineWithJobs, parseSessionJournal, readSessionJournal, SESSION_TIMELINE_MAX_BYTES,
  type SessionTimelineTurn,
} from '../src/execution/session-timeline.js';

const token = '{{SECRET_t5wbtok}}';

/** The privacy canaries: none of these may appear anywhere in a timeline response. */
const PROMPT_TEXT = 'PRIVATE-T5-PROMPT-do-not-leak';
const ASSISTANT_TEXT = 'PRIVATE-T5-ASSISTANT-TEXT-do-not-leak';
const TOOL_ARG = 'PRIVATE-T5-TOOL-ARG-do-not-leak';
const TOOL_RESULT = 'PRIVATE-T5-TOOL-RESULT-do-not-leak';
const ENV_VALUE = 'PRIVATE-T5-ENV-do-not-leak';
const COOKIE_VALUE = 'PRIVATE-T5-COOKIE-do-not-leak';
const SECRET = 'PRIVATE-T5-BEARER-do-not-leak';
const CANARIES = [PROMPT_TEXT, ASSISTANT_TEXT, TOOL_ARG, TOOL_RESULT, ENV_VALUE, COOKIE_VALUE, SECRET];

const SESSION_ID = 'session-t5aaaaaa-1111-2222-3333-444455556666';
const WORKSPACE = '--Users-scott-project--';

/** One JSONL line of the shape DSH really writes: `{ type, seq, time, data }`. */
function line(type: string, data: Record<string, unknown>, time: number, seq: number): string {
  return `${JSON.stringify({ type, seq, time, data })}\n`;
}

/**
 * A journal that exercises every field the timeline reads AND plants every canary in the fields it must
 * never read. 3 turns: turn 1 local-only, turn 2 dispatches one A2A task, turn 3 dispatches two.
 */
function journalText(base = 1_796_000_000_000): string {
  const chunks: string[] = [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: base, cwd: '/Users/scott/project', agentPreset: 'standard' })}\n`,
    // ---- turn 1: local exploration, 2 steps, 3 tool calls, one todo write ----------------------
    line('turn/start', { turn: 1 }, base, 1),
    line('step/start', { turn: 1, step: 1 }, base + 10, 2),
    line('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'reasoning', text: `${ASSISTANT_TEXT} reasoning` },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: JSON.stringify({ command: TOOL_ARG }) },
        { type: 'tool-call', id: 'c2', name: 'read', arguments: JSON.stringify({ path: TOOL_ARG }) },
      ] },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, totalTokens: 1020 },
    }, base + 20, 3),
    line('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: TOOL_ARG }) }, base + 21, 4),
    line('tool/result', { turn: 1, step: 1, callId: 'c1', result: `${TOOL_RESULT}\n${ENV_VALUE}\n${COOKIE_VALUE}` }, base + 22, 5),
    line('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: PROMPT_TEXT }] } }, base + 23, 6),
    line('todo/write', { turn: 1, todos: [{ content: 'a', status: 'pending' }, { content: 'b', status: 'pending' }] }, base + 24, 7),
    line('step/end', { turn: 1, step: 1 }, base + 25, 8),
    line('step/start', { turn: 1, step: 2 }, base + 30, 9),
    line('assistant/message', {
      turn: 1, step: 2,
      message: { role: 'assistant', content: [
        { type: 'text', text: ASSISTANT_TEXT },
        { type: 'tool-call', id: 'c3', name: 'grep', arguments: JSON.stringify({ pattern: TOOL_ARG }) },
      ] },
      usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 100 },
    }, base + 40, 10),
    line('step/end', { turn: 1, step: 2 }, base + 50, 11),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, base + 60_000, 12),
    // ---- turn 2: one A2A dispatch, 1 step --------------------------------------------------------
    line('turn/start', { turn: 2 }, base + 61_000, 13),
    line('step/start', { turn: 2, step: 1 }, base + 61_010, 14),
    line('assistant/message', {
      turn: 2, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: ASSISTANT_TEXT },
        { type: 'tool-call', id: 'c4', name: 'send_message', arguments: JSON.stringify({ text: TOOL_ARG, secret: SECRET }) },
      ] },
      usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 300 },
    }, base + 61_020, 15),
    line('step/end', { turn: 2, step: 1 }, base + 61_030, 16),
    line('turn/end', { turn: 2, reason: { kind: 'completed' } }, base + 121_000, 17),
    // ---- turn 3: two A2A dispatches, 3 steps -----------------------------------------------------
    line('turn/start', { turn: 3 }, base + 122_000, 18),
    line('step/start', { turn: 3, step: 1 }, base + 122_010, 19),
    line('assistant/message', { turn: 3, step: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c5', name: 'bash', arguments: '{}' }] },
      usage: { inputTokens: 10, outputTokens: 5 } }, base + 122_020, 20),
    line('step/start', { turn: 3, step: 2 }, base + 122_030, 21),
    line('assistant/message', { turn: 3, step: 2,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c6', name: 'bash', arguments: '{}' }] },
      usage: { inputTokens: 20, outputTokens: 5 } }, base + 122_040, 22),
    line('step/start', { turn: 3, step: 3 }, base + 122_050, 23),
    line('assistant/message', { turn: 3, step: 3,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c7', name: 'bash', arguments: '{}' }] },
      usage: { inputTokens: 30, outputTokens: 5 } }, base + 122_060, 24),
    line('turn/end', { turn: 3, reason: { kind: 'completed' } }, base + 182_000, 25),
    // A `todo/write` with no explicit turn: attributed to the turn that was open when it happened.
    line('turn/start', { turn: 4 }, base + 183_000, 26),
    line('todo/write', { todos: [{ content: 'x', status: 'done' }] }, base + 183_500, 27),
    line('turn/end', { turn: 4, reason: { kind: 'canceled' } }, base + 184_000, 28),
    // Garbage lines are skipped, not fatal.
    'not json at all\n',
    '\n',
    `${JSON.stringify({ type: 'unknown/record', data: { text: PROMPT_TEXT } })}\n`,
  ];
  return chunks.join('');
}

/** A multi-frame zstd file, exactly like DSH's append-per-flush journal. */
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
  writeJournal: (sessionId: string, content: string | Buffer, fileName?: string, workspace?: string) => Promise<string>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'session-timeline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionsDirectory = join(root, 'sessions');
  await mkdir(sessionsDirectory, { recursive: true });
  return {
    root,
    sessionsDirectory,
    writeJournal: async (sessionId, content, fileName = 'session.v4.jsonl', workspace = WORKSPACE) => {
      const directory = join(sessionsDirectory, workspace, sessionId);
      await mkdir(directory, { recursive: true });
      const file = join(directory, fileName);
      await writeFile(file, content);
      return file;
    },
  };
}

// -------------------------------------------------------------------------------------------------
// Parsing: metadata only, canaries dropped
// -------------------------------------------------------------------------------------------------

test('PR-T5: a plain .jsonl journal parses into per-turn metadata with no transcript text', () => {
  const turns = parseSessionJournal(journalText());
  assert.equal(turns.length, 4, 'four turns were recorded');
  const [one, two, three, four] = turns;
  assert.equal(one!.turn, 1);
  assert.equal(one!.steps, 2, 'two step/start records');
  assert.equal(one!.toolCalls, 3, 'three tool-call blocks across the two assistant messages');
  assert.equal(one!.todoUpdates, 2, 'the todo/write carried two items');
  assert.equal(one!.inputTokens, 100 + 900 + 50 + 100, 'input + cacheRead + cacheWrite, summed');
  assert.equal(one!.outputTokens, 30);
  assert.equal(one!.cachedTokens, 900 + 100);
  assert.equal(one!.reason, 'completed');
  assert.ok(one!.durationMs === 60_000, `turn 1 lasted 60s, got ${one!.durationMs}`);
  assert.deepEqual(one!.dispatchedJobs, [], 'parsing anchors no jobs; merging does');

  assert.equal(two!.steps, 1);
  assert.equal(two!.toolCalls, 1);
  assert.equal(three!.steps, 3);
  assert.equal(three!.toolCalls, 3);
  // A `todo/write` without a turn number belongs to the turn that was open.
  assert.equal(four!.todoUpdates, 1);
  assert.equal(four!.reason, 'canceled');
});

test('PR-T5: the parser never retains prompt, assistant text, tool arguments, tool results or secrets', () => {
  const serialized = JSON.stringify(parseSessionJournal(journalText()));
  for (const canary of CANARIES) {
    assert.equal(serialized.includes(canary), false, `the parsed turns must not contain ${canary}`);
  }
  // Nor do the field NAMES of a transcript appear: the model is counts and a clock, not a log.
  for (const forbidden of ['"content"', '"arguments"', '"result"', '"text"', '"reasoning"']) {
    assert.equal(serialized.includes(forbidden), false, `no ${forbidden} field may survive parsing`);
  }
});

test('PR-T5: a corrupt line is skipped instead of failing the whole journal', () => {
  const text = [
    line('turn/start', { turn: 1 }, 1_000, 1),
    '{"type":"assistant/message","data":{"turn":1,"message":',   // truncated JSON
    'null\n',
    '[1,2,3]\n',
    `${JSON.stringify({ type: 'assistant/message', data: { turn: 1, step: 1 } })}\n`,   // no message
    `${JSON.stringify({ type: 'step/start', data: { turn: 'nope' } })}\n`,              // bad turn number
    line('step/start', { turn: 1, step: 1 }, 1_010, 2),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2_000, 3),
  ].join('');
  const turns = parseSessionJournal(text);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.steps, 1);
  assert.equal(turns[0]!.durationMs, 1_000);
});

// -------------------------------------------------------------------------------------------------
// Real decompression: multi-frame zstd, the way DSH writes it
// -------------------------------------------------------------------------------------------------

test('PR-T5: a multi-frame .jsonl.zstd journal is fully decompressed, not just its first frame', () => {
  const text = journalText();
  const compressed = multiFrameZstd(text, 8);
  // Falsifiability: one plain `zstdDecompressSync` sees only the first frame, which is the `session`
  // header — so the naive implementation would parse ZERO turns.
  const singleDecode = zstdDecompressSync(compressed).toString('utf8');
  const firstFrameOnly = JSON.parse(singleDecode.trim().split('\n')[0]!) as { type: string };
  assert.equal(firstFrameOnly.type, 'session', 'a single decode really does stop at the session header');
  const naiveTurns = parseSessionJournal(singleDecode).length;
  assert.ok(naiveTurns < 4, `the naive single-frame read loses turns: it found ${naiveTurns} of 4`);
  assert.equal(singleDecode.includes('turn/end'), false, 'and it never reaches the first turn/end');

  const decoded = decompressZstdFrames(compressed).toString('utf8');
  // Frame boundaries do not fall on line boundaries, so compare the LINE CONTENT, not the raw bytes.
  assert.deepEqual(decoded.split('\n').filter(Boolean), text.split('\n').filter(Boolean),
    'the frame walk reassembles every journal line, in order');
  assert.equal(parseSessionJournal(decoded).length, 4);
});

test('PR-T5: a .zstd journal on disk parses exactly like the same .jsonl', async t => {
  const f = await fixture(t);
  const text = journalText();
  await f.writeJournal(SESSION_ID, multiFrameZstd(text), 'session.v4.jsonl.zstd');
  const timeline = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory,
    jobs: [{ jobId: 'job-a', executionStatus: 'completed', createdAt: new Date(1_796_000_061_500).toISOString() }] });
  assert.equal(timeline.available, true, `expected an available timeline, got ${timeline.reason}`);
  assert.equal(timeline.turns.length, 4);
  assert.equal(timeline.summary.totalSteps, 2 + 1 + 3 + 0);
  assert.equal(timeline.summary.totalToolCalls, 3 + 1 + 3 + 0);
  assert.equal(timeline.summary.totalTodoUpdates, 2 + 0 + 0 + 1);
  assert.equal(timeline.summary.a2aTurns, 1, 'the job landed inside turn 2');
  assert.equal(timeline.turns[1]!.dispatchedJobs.map(job => job.jobId).join(','), 'job-a');
  assert.match(timeline.reason ?? '', /^journal: session\.v4\.jsonl\.zstd$/);
});

// -------------------------------------------------------------------------------------------------
// Anchoring A2A jobs to turns
// -------------------------------------------------------------------------------------------------

const turn = (number: number, startedAt: string, endedAt?: string): SessionTimelineTurn => ({
  turn: number, startedAt, ...(endedAt === undefined ? {} : { endedAt }),
  steps: 0, toolCalls: 0, todoUpdates: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, dispatchedJobs: [],
});

test('PR-T5: a dispatch inside a turn window anchors to that turn; a gap anchors to the preceding turn', () => {
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:02:00.000Z', '2026-12-06T01:03:00.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // Inside turn 1.
    { jobId: 'inside-1', executionStatus: 'completed', createdAt: '2026-12-06T01:00:30.000Z' },
    // In the gap between turn 1 and turn 2: the coordinator's LAST act was turn 1, so turn 1 owns it.
    { jobId: 'gap', executionStatus: 'working', createdAt: '2026-12-06T01:01:30.000Z' },
    // Inside turn 2.
    { jobId: 'inside-2', executionStatus: 'completed', createdAt: '2026-12-06T01:02:30.000Z' },
    // Before the first turn and after the last: no turn can honestly own these.
    { jobId: 'before', executionStatus: 'completed', createdAt: '2026-12-06T00:59:00.000Z' },
    { jobId: 'after', executionStatus: 'completed', createdAt: '2026-12-06T02:00:00.000Z' },
    // No timestamp at all.
    { jobId: 'undated', executionStatus: 'completed' },
  ]);
  assert.deepEqual(merged.turns[0]!.dispatchedJobs.map(job => job.jobId), ['inside-1', 'gap']);
  assert.deepEqual(merged.turns[1]!.dispatchedJobs.map(job => job.jobId), ['inside-2']);
  assert.deepEqual(merged.unmatchedJobs.map(job => job.jobId), ['before', 'after', 'undated']);
  // A job with no explicit traceId is its own trace, exactly like the ledger rule.
  assert.equal(merged.turns[0]!.dispatchedJobs[0]!.traceId, 'inside-1');
  assert.equal(merged.summary.totalTurns, 2);
  assert.equal(merged.summary.a2aTurns, 2);
  assert.equal(merged.summary.localOnlyTurns, 0);
  // The input is never mutated: the pure function copies its turns.
  assert.deepEqual(turns[0]!.dispatchedJobs, []);
});

test('PR-T5: localOnlyTurns counts the turns that dispatched nothing, and the summary sums the rest', () => {
  const turns: SessionTimelineTurn[] = [
    { ...turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:00:10.000Z'), steps: 4, toolCalls: 7, todoUpdates: 2,
      inputTokens: 100, outputTokens: 20 },
    { ...turn(2, '2026-12-06T01:01:00.000Z', '2026-12-06T01:01:30.000Z'), steps: 1, toolCalls: 1 },
    { ...turn(3, '2026-12-06T01:02:00.000Z'), steps: 2, toolCalls: 3, inputTokens: 5, outputTokens: 1 },
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    { jobId: 'j1', traceId: 'trace-1', title: '官网改造 · 前端', executionStatus: 'completed', createdAt: '2026-12-06T01:01:05.000Z' },
  ]);
  assert.deepEqual(merged.summary, {
    totalTurns: 3,
    a2aTurns: 1,
    localOnlyTurns: 2,
    totalSteps: 7,
    totalToolCalls: 11,
    totalTodoUpdates: 2,
    // Turn 3 never closed, so it contributes no duration: the total is the two measured turns only.
    totalDurationMs: 10_000 + 30_000,
    totalTokens: (100 + 20) + 0 + (5 + 1),
  });
  assert.equal(merged.turns[1]!.dispatchedJobs[0]!.title, '官网改造 · 前端');
});

test('PR-T5: with no anchored turn at all, every job is unmatched instead of guessed onto one', () => {
  const merged = mergeSessionTimelineWithJobs([{ ...turn(1, '2026-12-06T01:00:00.000Z'), startedAt: undefined }],
    [{ jobId: 'j1', executionStatus: 'completed', createdAt: '2026-12-06T01:00:00.000Z' }]);
  assert.deepEqual(merged.unmatchedJobs.map(job => job.jobId), ['j1']);
  assert.equal(merged.summary.localOnlyTurns, 1, 'a turn that owns nothing is a local-only turn');
});

// -------------------------------------------------------------------------------------------------
// Path safety and fail-open
// -------------------------------------------------------------------------------------------------

test('PR-T5: session ids carrying a separator, traversal or a control character are refused', () => {
  for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', 'session\u0000x', 'session\u001fx', ' session', 'session ', 'session\u007fx',
    '.hidden', 'a'.repeat(200)]) {
    assert.equal(isValidSessionId(bad), false, `${JSON.stringify(bad)} must be refused`);
  }
  for (const good of ['session-abc', 'session-2f1a-4c3d', 'orchestrator-14cd049b', 'a', 'A.b_c-1']) {
    assert.equal(isValidSessionId(good), true, `${good} must be accepted`);
  }
  // `locateSessionJournals` is a second line of defence: a bad id yields no candidate file at all.
  assert.deepEqual(locateSessionJournals('/nonexistent', '../../etc'), []);
  assert.deepEqual(locateSessionJournals('/nonexistent', 'session-ok'), []);
});

test('PR-T5: a missing session, an empty tree and a non-journal file are all fail-open', async t => {
  const f = await fixture(t);
  const missing = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'session_not_found');
  assert.deepEqual(missing.turns, []);
  assert.deepEqual(missing.unmatchedJobs, []);
  assert.deepEqual(missing.summary, { totalTurns: 0, a2aTurns: 0, localOnlyTurns: 0, totalSteps: 0,
    totalToolCalls: 0, totalTodoUpdates: 0, totalTokens: 0 });

  // A directory that holds something which is not a journal: still "not found", never a throw.
  await f.writeJournal(SESSION_ID, 'x', 'notes.txt');
  assert.equal(buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory }).available, false);

  // A journal with no parsable turn: reported, not crashed.
  await f.writeJournal(SESSION_ID, 'garbage\n', 'session.v4.jsonl');
  const empty = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(empty.available, false);
  assert.equal(empty.reason, 'session_has_no_turns');

  // An unreadable sessions root: still an answer.
  const unreadable = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: join(f.root, 'nope') });
  assert.equal(unreadable.available, false);
});

test('PR-T5: a corrupt zstd payload and an oversized journal are reported, never thrown', async t => {
  const f = await fixture(t);
  // A file that claims to be zstd but is not: the frame walk finds nothing and yields no turn.
  await f.writeJournal(SESSION_ID, Buffer.from([0x00, 0x01, 0x02, 0x03]), 'session.v4.jsonl.zstd');
  const corrupt = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(corrupt.available, false);
  assert.ok((corrupt.reason ?? '').length > 0);

  // An oversized journal is refused by size BEFORE it is read.
  await f.writeJournal(SESSION_ID, journalText(), 'session.v4.jsonl');
  assert.throws(() => readSessionJournal(join(f.sessionsDirectory, WORKSPACE, SESSION_ID, 'session.v4.jsonl'), 64),
    /over the 64 byte limit/);
  const limited = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory, maxBytes: 64 });
  assert.equal(limited.available, false);
  assert.match(limited.reason ?? '', /session_unreadable|session_has_no_turns/);
  assert.equal(SESSION_TIMELINE_MAX_BYTES, 64 * 1024 * 1024, 'the documented cap is 64 MiB');
});

test('PR-T5: the newest schema version wins, and a bad version falls back to the readable one', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText(), 'session.v3.jsonl');
  await f.writeJournal(SESSION_ID, journalText(), 'session.v4.jsonl');
  const files = locateSessionJournals(f.sessionsDirectory, SESSION_ID);
  assert.deepEqual(files.map(file => file.slice(file.lastIndexOf('/') + 1)), ['session.v4.jsonl', 'session.v3.jsonl'],
    'newest version first');
  // When the newest is unreadable, the older one is used rather than answering "unavailable".
  await f.writeJournal(SESSION_ID, 'garbage\n', 'session.v5.jsonl');
  const timeline = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, `expected the v4 fallback, got ${timeline.reason}`);
  assert.match(timeline.reason ?? '', /session\.v4\.jsonl$/);
});

// -------------------------------------------------------------------------------------------------
// The HTTP route
// -------------------------------------------------------------------------------------------------

interface RouteFixture { request: (path: string, init?: RequestInit, credential?: string | null) => Promise<Response>; gateway: () => any; root: string }

async function routeFixture(t: TestContext, sessionsDirectory: string): Promise<RouteFixture> {
  const root = await mkdtemp(join(tmpdir(), 'session-timeline-route-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json',
    workbench: { token, reviewerId: 'local-owner', reviewerName: '本机用户' },
    sessionTimeline: { sessionsDir: sessionsDirectory },
  };
  const host = await serveA2AGateway(config, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  return {
    request: (path, init = {}, credential = token) => fetch(`http://127.0.0.1:${host.port}${path}`, {
      ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
    }),
    gateway: () => host.gateway,
    root,
  };
}

test('PR-T5: GET /workbench/telemetry/sessions/:id/timeline returns turns, anchored jobs and a summary', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, multiFrameZstd(journalText()), 'session.v4.jsonl.zstd');
  const route = await routeFixture(t, f.sessionsDirectory);
  const gateway = route.gateway();
  // Seed one real ledger job dispatched by this session inside turn 2's window.
  const base = 1_796_000_000_000;
  const prepared = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '官网改造 · 首页重构',
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: { prompt: PROMPT_TEXT, env: ENV_VALUE, authorization: `Bearer ${SECRET}` },
  });
  gateway.ledger.readonlyState().jobs[prepared.job.jobId]!.createdAt = new Date(base + 61_500).toISOString();

  const response = await route.request(`/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/timeline`);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.sessionId, SESSION_ID);
  assert.equal(body.available, true);
  assert.equal(body.turns.length, 4);
  assert.equal(body.summary.totalTurns, 4);
  assert.equal(body.summary.a2aTurns, 1);
  assert.equal(body.summary.localOnlyTurns, 3);
  assert.equal(body.summary.totalSteps, 6);
  assert.equal(body.summary.totalToolCalls, 7);
  assert.equal(body.summary.totalTodoUpdates, 3);
  assert.equal(body.turns[1].dispatchedJobs.length, 1);
  assert.equal(body.turns[1].dispatchedJobs[0].jobId, prepared.job.jobId);
  assert.equal(body.turns[1].dispatchedJobs[0].title, '官网改造 · 首页重构');
  assert.equal(body.turns[1].dispatchedJobs[0].traceId, prepared.job.jobId, 'a root job is its own trace');
  // The PRIVACY assertion: no canary anywhere in the serialized answer.
  const serialized = JSON.stringify(body);
  for (const canary of CANARIES) assert.equal(serialized.includes(canary), false, `the response must not contain ${canary}`);
});

test('PR-T5: the timeline route is GET-only, requires the workbench credential and writes nothing', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText(), 'session.v4.jsonl');
  const route = await routeFixture(t, f.sessionsDirectory);
  const gateway = route.gateway();
  const path = `/workbench/telemetry/sessions/${encodeURIComponent(SESSION_ID)}/timeline`;
  const before = JSON.stringify(gateway.ledger.snapshot());

  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const response = await route.request(path, { method, headers: { 'Content-Type': 'application/json' },
      body: method === 'DELETE' ? undefined : '{}' });
    assert.equal(response.status, 405, `${method} must be 405`);
    assert.equal((await response.json() as any).error, 'Method not allowed');
  }
  assert.equal((await route.request(path, {}, null)).status, 401, 'no token is 401');
  assert.equal((await route.request(path, {}, 'wrong')).status, 401, 'a wrong token is 401');
  assert.equal((await route.request(path, { headers: { Origin: 'http://web.example' } })).status, 403,
    'a browser origin on the bearer API is 403');
  assert.equal((await route.request(path)).status, 200);

  // Read-only: the ledger bytes are unchanged after every one of those calls.
  assert.equal(JSON.stringify(gateway.ledger.snapshot()), before, 'the timeline route must never write the ledger');
  assert.equal(gateway.storageHealthy, true);
});

test('PR-T5: an unusable sessionId is a 400 before any filesystem access; an unknown one is a fail-open 200', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText(), 'session.v4.jsonl');
  const route = await routeFixture(t, f.sessionsDirectory);

  // Traversal, separators and control characters never reach `locateSessionJournals`. Note that the
  // WHATWG URL parser resolves a literal `%2e%2e` segment itself, so that one 404s as "no route"
  // instead of reaching the 400 — either way it is refused, and the assertion is "never a 200".
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', '%2e%2e', 'session%00x', 'session%2Fx', '..']) {
    const response = await route.request(`/workbench/telemetry/sessions/${bad}/timeline`);
    assert.notEqual(response.status, 200, `${bad} must be refused, got ${response.status}`);
    assert.ok([400, 404].includes(response.status), `${bad} must be 400 or 404, got ${response.status}`);
  }
  // The cases the route itself sees are the ones it must name precisely.
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'session%00x', 'session%2Fx']) {
    const response = await route.request(`/workbench/telemetry/sessions/${bad}/timeline`);
    assert.equal(response.status, 400, `${bad} must be a 400, got ${response.status}`);
    assert.equal((await response.json() as any).error, 'invalid_session_id');
  }
  // `/sessions//timeline` and a nested path are not session routes.
  assert.equal((await route.request('/workbench/telemetry/sessions//timeline')).status, 400);
  assert.equal((await route.request('/workbench/telemetry/sessions/a/b/timeline')).status, 400);
  // A suffix that is not `/timeline` is not this route.
  assert.equal((await route.request(`/workbench/telemetry/sessions/${SESSION_ID}/turns`)).status, 404);

  // A well-formed but unknown session: 200 with `available: false` and an empty, complete shape.
  const unknown = await route.request('/workbench/telemetry/sessions/session-does-not-exist/timeline');
  assert.equal(unknown.status, 200, 'a missing journal must not be an error status');
  const body = await unknown.json() as any;
  assert.equal(body.available, false);
  assert.equal(body.reason, 'session_not_found');
  assert.deepEqual(body.turns, []);
  assert.deepEqual(body.unmatchedJobs, []);
  assert.deepEqual(body.summary, { totalTurns: 0, a2aTurns: 0, localOnlyTurns: 0, totalSteps: 0,
    totalToolCalls: 0, totalTodoUpdates: 0, totalTokens: 0 });

  // A query string is refused: this route takes no parameters, so accepting one would be a silent typo.
  assert.equal((await route.request(`/workbench/telemetry/sessions/${SESSION_ID}/timeline?limit=5`)).status, 400);
});
