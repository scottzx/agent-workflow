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
 * flush. A per-platform `zstdDecompressSync` (macOS: first frame only; newer libzstd: `offset..EOF`) is
 * exactly what the walk must normalise, so the tests assert the WALK's output, never one bare decode.
 */
import assert from 'node:assert/strict';
import { chmodSync, realpathSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  buildSessionTimeline, decompressZstdFrames, isValidSessionId, locateSessionJournals,
  mergeSessionTimelineWithJobs, parseSessionJournal, readDshSessionMetadata, readSessionJournal,
  resetCanonicalWorkspaceCache, resetSessionMetadataCache, resetSessionTimelineCache, resolveCanonicalWorkspace,
  sessionMetadataCacheStats, sessionTimelineCacheStats,
  SESSION_TIMELINE_CACHE_LIMIT, SESSION_TIMELINE_MAX_BYTES,
  type SessionTimelineTurn, type ZstdFrameDecoder,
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
  assert.equal(one!.cachedTokens, 900, 'cached = cache READ only; a cache WRITE is stored, not a hit');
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
// S1 / S5 / S6 / S8: identifier whitelist, unversioned journals, path-free reasons, ISO timestamps
// -------------------------------------------------------------------------------------------------

test('PR-T5 S1: a turn reason kind that is not an identifier is dropped, never echoed', () => {
  const text = [
    line('turn/start', { turn: 1 }, 1_000, 1),
    // A journal (or an attacker with write access to it) cannot smuggle prose, a path or a secret into
    // the API through `reason.kind`.
    line('turn/end', { turn: 1, reason: { kind: '../../etc/passwd is my prompt' } }, 2_000, 2),
    line('turn/start', { turn: 2 }, 3_000, 3),
    line('turn/end', { turn: 2, reason: { kind: 'canceled' } }, 4_000, 4),
    line('turn/start', { turn: 3 }, 5_000, 5),
    line('turn/end', { turn: 3, reason: { kind: 'x'.repeat(40) } }, 6_000, 6),
  ].join('');
  const turns = parseSessionJournal(text);
  assert.equal(turns[0]!.reason, undefined, 'free text is not a reason identifier');
  assert.equal(turns[1]!.reason, 'canceled', 'a real identifier still survives');
  assert.equal(turns[2]!.reason, undefined, 'an over-long kind is refused too');
  assert.equal(JSON.stringify(turns).includes('etc/passwd'), false);
});

test('PR-T5 S8: a journal that timestamps records as ISO strings still produces durations', () => {
  const text = [
    `${JSON.stringify({ type: 'turn/start', time: '2026-12-06T01:00:00.000Z', data: { turn: 1 } })}\n`,
    `${JSON.stringify({ type: 'turn/end', time: '2026-12-06T01:00:02.500Z', data: { turn: 1 } })}\n`,
  ].join('');
  const turns = parseSessionJournal(text);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.durationMs, 2_500);
});

test('PR-T5 S5: an unversioned session.jsonl / session.jsonl.zstd is located and parsed', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText(), 'session.jsonl');
  const plain = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(plain.available, true);
  assert.equal(plain.turns.length, 4);
  assert.match(plain.reason ?? '', /^journal: session\.jsonl$/);

  const g = await fixture(t);
  await g.writeJournal(SESSION_ID, multiFrameZstd(journalText()), 'session.jsonl.zstd');
  const compressed = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: g.sessionsDirectory });
  assert.equal(compressed.available, true);
  assert.equal(compressed.turns.length, 4, 'a versionless compressed journal decompresses frame by frame');
});

test('PR-T5 S4: a symlinked session directory is refused, so the walk cannot escape the archive', async t => {
  const f = await fixture(t);
  // A real session tree OUTSIDE the sessions root, then a symlink pointing at it from inside.
  const outside = join(f.root, 'outside', 'session-evil');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'session.v4.jsonl'), journalText());
  const workspace = join(f.sessionsDirectory, WORKSPACE);
  await mkdir(workspace, { recursive: true });
  symlinkSync(outside, join(workspace, 'session-evil'), 'dir');

  assert.deepEqual(locateSessionJournals(f.sessionsDirectory, 'session-evil'), [],
    'a symlinked session directory must not be read');
  const timeline = buildSessionTimeline({ sessionId: 'session-evil', sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, false);
  assert.equal(timeline.reason, 'session_not_found');
});

test('PR-T5 S6: an unreadable journal reports a code, never a machine-local absolute path', async t => {
  const f = await fixture(t);
  const file = await f.writeJournal(SESSION_ID, journalText());
  chmodSync(file, 0o000);
  // Restore before the fixture's rm removes the tree; a failure here must not mask the assertions.
  t.after(() => { try { chmodSync(file, 0o600); } catch { /* already gone */ } });
  const timeline = buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, false);
  const reason = timeline.reason ?? '';
  assert.match(reason, /^session_unreadable: [A-Z0-9_]+$/,
    `the reason must be a code, got ${reason}`);
  assert.equal(reason.includes(f.root), false, 'the temp root must not leak');
  assert.equal(reason.includes(f.sessionsDirectory), false, 'no absolute path may leak');
});

// -------------------------------------------------------------------------------------------------
// Real decompression: multi-frame zstd, the way DSH writes it
// -------------------------------------------------------------------------------------------------

test('PR-T5: a multi-frame .jsonl.zstd journal is decompressed exactly once per frame', () => {
  const text = journalText();
  const compressed = multiFrameZstd(text, 8);
  // Platform-independence (CI Linux vs dev macOS): do NOT assert what a single bare
  // `zstdDecompressSync(compressed)` returns. macOS decodes only the first frame, while newer libzstd on
  // Linux decodes `offset..EOF` in one call — asserting the first-frame behaviour is what made the old
  // test pass locally and fail on CI. Assert the WALK's result instead.
  const decoded = decompressZstdFrames(compressed).toString('utf8');
  // Frame boundaries do not fall on line boundaries, so compare the LINE CONTENT, not the raw bytes.
  assert.deepEqual(decoded.split('\n').filter(Boolean), text.split('\n').filter(Boolean),
    'the frame walk reassembles every journal line, in order, exactly once');
  const turns = parseSessionJournal(decoded);
  assert.equal(turns.length, 4);
  // Falsifiability for the duplication bug: the total steps are the journal's own 2+1+3+0, NOT a
  // multiple of it. A walk that decodes a frame more than once reports 12/18/24 here.
  assert.equal(turns.reduce((sum, turn) => sum + turn.steps, 0), 6);
});

test('PR-T5: a false zstd magic inside a frame is skipped, never used to truncate the walk', () => {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  // A raw-block frame that LITERALLY contains the magic bytes at a non-zero offset: a real frame, not a
  // corrupted one. `zstdCompressSync` stores this small payload uncompressed, so the magic survives.
  const payload = Buffer.concat([Buffer.from('line before\n'), magic, Buffer.from('\nline after\n')]);
  const frame = zstdCompressSync(payload);
  const offsets: number[] = [];
  for (let at = frame.indexOf(magic); at >= 0; at = frame.indexOf(magic, at + 1)) offsets.push(at);
  assert.ok(offsets.length >= 2, `fixture must embed a false magic inside the frame, saw ${offsets.length}`);
  // The walk must return the WHOLE payload once, not stop at the internal magic (S3) and not repeat it.
  const decoded = decompressZstdFrames(Buffer.concat([frame, zstdCompressSync(Buffer.from('tail\n'))]));
  assert.equal(decoded.toString('latin1'), `${payload.toString('latin1')}tail\n`);
});

test('PR-T5: a decompression bomb is refused by the per-frame output ceiling (S2)', () => {
  const frame = zstdCompressSync(Buffer.from('x'.repeat(4_096)));
  assert.throws(() => decompressZstdFrames(frame, 32), /exceeds 32 bytes when decompressed/,
    'a single frame larger than the budget must throw, not fill memory');
  // The guard is a CEILING, not a fixed size: the same frame decodes fine under a generous budget.
  assert.equal(decompressZstdFrames(frame, 4_096).length, 4_096);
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
  steps: 0, toolCalls: 0, todoUpdates: 0, todoCreated: 0, todoUpdated: 0, todoClosed: 0,
  inputTokens: 0, outputTokens: 0, cachedTokens: 0, dispatchedJobs: [],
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
    totalTodoCreated: 0,
    totalTodoUpdated: 0,
    totalTodoClosed: 0,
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
// PR-T9: returnTurn anchoring, returnedJobs, and crossSessionMessages
// -------------------------------------------------------------------------------------------------

test('PR-T9: returnTurn anchors a completed sub-task to the turn whose window contains its completedAt, merged back in returnedJobs, several per turn', () => {
  const turns = [
    // Turn 1 dispatches three tasks; turn 2 is a local turn; turn 3's window receives all three receipts.
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:02:00.000Z', '2026-12-06T01:02:30.000Z'),
    turn(3, '2026-12-06T01:10:00.000Z', '2026-12-06T01:12:00.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // Three tasks all finish inside T3's window → they all merge back into the SAME turn (T3).
    { jobId: 'a', executionStatus: 'completed', createdAt: '2026-12-06T01:00:30.000Z', completedAt: '2026-12-06T01:11:00.000Z' },
    { jobId: 'b', executionStatus: 'completed', createdAt: '2026-12-06T01:00:40.000Z', completedAt: '2026-12-06T01:11:30.000Z' },
    { jobId: 'c', executionStatus: 'completed', createdAt: '2026-12-06T01:00:50.000Z', completedAt: '2026-12-06T01:11:45.000Z' },
  ]);
  assert.deepEqual(merged.turns[0]!.dispatchedJobs.map(job => job.jobId), ['a', 'b', 'c']);
  assert.equal(merged.turns[2]!.returnedJobs!.map(job => job.jobId).sort().join(','), 'a,b,c', 'all three receipts merge into turn 3');
  for (const job of merged.turns[2]!.returnedJobs!) {
    assert.equal(job.returnTurn, 3, `${job.jobId} returnTurn is the merge turn`);
    assert.equal(job.returnTurn! >= 1, true, 'returnTurn is never earlier than the dispatch turn');
  }
  assert.equal(merged.turns[0]!.returnedJobs!.length, 0, 'the dispatch turn merges nothing back');
});

test('PR-T9: a same-turn fork-and-return and a still-open (no completedAt) branch keep their lanes', () => {
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:02:00.000Z', '2026-12-06T01:02:30.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // `roundtrip`: dispatched AND completed inside turn 1 → returnTurn === forkTurn (1).
    { jobId: 'roundtrip', executionStatus: 'completed', createdAt: '2026-12-06T01:00:10.000Z', completedAt: '2026-12-06T01:00:50.000Z' },
    // `open`: dispatched turn 1, no completedAt → still running, so no returnTurn.
    { jobId: 'open', executionStatus: 'working', createdAt: '2026-12-06T01:00:20.000Z' },
  ]);
  const rt = merged.turns[0]!.dispatchedJobs.find(job => job.jobId === 'roundtrip')!;
  assert.equal(rt.returnTurn, 1, 'a same-turn round-trip returns to its own turn');
  assert.deepEqual(merged.turns[0]!.returnedJobs!.map(job => job.jobId), ['roundtrip']);
  const open = merged.turns[0]!.dispatchedJobs.find(job => job.jobId === 'open')!;
  assert.equal(open.returnTurn, undefined, 'a branch with no completedAt has no returnTurn (still running)');
  assert.equal(merged.turns[1]!.returnedJobs!.length, 0);
});

test('PR-T9: completedAt in the gap between two turns anchors to the immediately FOLLOWING turn', () => {
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:06:00.000Z', '2026-12-06T01:07:00.000Z'),
    turn(3, '2026-12-06T01:08:00.000Z', '2026-12-06T01:09:00.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // dispatched in turn 1; the receipt arrives in the default gap between turn 1 and turn 2.
    { jobId: 'g1', executionStatus: 'completed', createdAt: '2026-12-06T01:00:30.000Z', completedAt: '2026-12-06T01:04:00.000Z' },
    // A receipt that lands before the first dispatch? Impossible by construction; but a gap between
    // turn 2 and turn 3 anchors to turn 3 (the next turn).
    { jobId: 'g2', executionStatus: 'completed', createdAt: '2026-12-06T01:06:30.000Z', completedAt: '2026-12-06T01:07:30.000Z' },
  ]);
  assert.equal(merged.turns[1]!.returnedJobs!.map(job => job.jobId).join(','), 'g1', 'gap before turn 2 anchors forward to turn 2');
  assert.equal(merged.turns[1]!.returnedJobs![0]!.returnTurn, 2);
  assert.ok(merged.turns[1]!.returnedJobs![0]!.returnTurn! >= 1, 'never earlier than the fork turn');
  // g2's completedAt is inside the gap between turn 2 (ends 01:07:00) and turn 3 (starts 01:08:00).
  assert.equal(merged.turns[2]!.returnedJobs!.map(job => job.jobId).join(','), 'g2', 'gap before turn 3 anchors forward to turn 3');
});

test('PR-T9: crossSessionMessages anchor to the turn whose window contains their sentAt', () => {
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:02:00.000Z', '2026-12-06T01:02:30.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [], [
    { messageId: 'm1', direction: 'out', peerSessionId: 'session-peer-1', sentAt: '2026-12-06T01:00:20.000Z' },
    // In the gap before turn 2 → forward to turn 2.
    { messageId: 'm2', direction: 'in', peerSessionId: 'session-peer-2', sentAt: '2026-12-06T01:01:30.000Z' },
  ]);
  assert.deepEqual(merged.turns[0]!.crossSessionMessages!.map(message => message.messageId), ['m1']);
  assert.equal((merged.turns[0]!.crossSessionMessages![0] as { sentAt?: string })?.sentAt, '2026-12-06T01:00:20.000Z');
  assert.deepEqual(merged.turns[1]!.crossSessionMessages!.map(message => message.messageId), ['m2']);
  assert.equal(merged.turns[1]!.crossSessionMessages![0]!.turn, 2);
});

test('PR-T9: branch metadata (childSessionId, durationMs, branchKind) is projected from input to output jobs', () => {
  const turns = [turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z')];
  const merged = mergeSessionTimelineWithJobs(turns, [{
    jobId: 'j1', executionStatus: 'completed', createdAt: '2026-12-06T01:00:30.000Z',
    childSessionId: 'session-child-1', durationMs: 1234, branchKind: 'review',
    completedAt: '2026-12-06T01:00:50.000Z',
  }]);
  const job = merged.turns[0]!.dispatchedJobs[0]!;
  assert.equal(job.childSessionId, 'session-child-1');
  assert.equal(job.durationMs, 1234);
  assert.equal(job.branchKind, 'review');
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
    totalToolCalls: 0, totalTodoUpdates: 0, totalTodoCreated: 0, totalTodoUpdated: 0, totalTodoClosed: 0, totalTokens: 0 });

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

test('PR-T9: workbenchSessionTimeline projects childSessionId, returnTurn, branchKind and sessionTitle', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const base = 1_796_000_000_000;
  // A journal with a human title (and the standard 4-turn windows) so the breadcrumb is not a bare id.
  const titled = `${line('session/title', { title: '一芥智能官网展示' }, base, 0)}${journalText()}`;
  await f.writeJournal(SESSION_ID, multiFrameZstd(titled), 'session.v4.jsonl.zstd');
  const route = await routeFixture(t, f.sessionsDirectory);
  const gateway = route.gateway();

  // Seed a REVIEW-routed job dispatched inside turn 2 and whose receipt arrives inside turn 3. The
  // input carries every privacy canary, so the later serialization scan is a real leak test.
  const prepared = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '官网视觉走查',
    targetSnapshot: { targetId: 'reviewer', provider: 'resident_role', roleId: 'reviewer' },
    input: { routingSlot: 'reviewer', prompt: PROMPT_TEXT, env: ENV_VALUE, cookie: COOKIE_VALUE,
      authorization: `Bearer ${SECRET}`, toolResult: TOOL_RESULT, assistant: ASSISTANT_TEXT },
  });
  const job = gateway.ledger.readonlyState().jobs[prepared.job.jobId]!;
  job.createdAt = new Date(base + 61_500).toISOString(); // inside turn 2 [61_000, 121_000]
  // Drive the attempt's PR-T9 facts straight onto the hot ledger (the runtime submission path is not
  // what this test is about): a child session, a reviewer routing slot, and a receipt inside turn 3.
  const attempt = gateway.ledger.readonlyState().attempts[prepared.attempt.attemptId]!;
  attempt.input = { routingSlot: 'reviewer', prompt: PROMPT_TEXT, env: ENV_VALUE, cookie: COOKIE_VALUE,
    authorization: `Bearer ${SECRET}`, toolResult: TOOL_RESULT, assistant: ASSISTANT_TEXT };
  attempt.backendRunRef = {
    remote: 'local', taskId: `task-${prepared.job.jobId}`, sessionId: 'session-child-77777777-0000-0000-0000-000000000001',
  };
  attempt.timing = {
    preparedAt: new Date(base + 61_000).toISOString(),
    dispatchedAt: new Date(base + 61_200).toISOString(),
    terminalAt: new Date(base + 150_000).toISOString(),
    noticeDeliveredAt: new Date(base + 160_000).toISOString(), // inside turn 3 [122_000, 182_000]
  };

  const timeline = gateway.workbenchSessionTimeline(SESSION_ID);
  assert.equal(timeline.available, true, 'the seeded session has a readable journal');
  assert.equal(timeline.sessionTitle, '一芥智能官网展示', 'the timeline carries the session title for the breadcrumb');

  const turn2 = timeline.turns.find((item: SessionTimelineTurn) => item.turn === 2)!;
  assert.equal(turn2.dispatchedJobs.length, 1);
  const dispatched = turn2.dispatchedJobs[0]!;
  assert.equal(dispatched.jobId, prepared.job.jobId);
  assert.equal(dispatched.childSessionId, 'session-child-77777777-0000-0000-0000-000000000001', 'backendRunRef.sessionId becomes childSessionId');
  assert.equal(dispatched.branchKind, 'review', 'a reviewer-routed attempt is classified review');
  assert.equal(dispatched.returnTurn, 3, 'the receipt inside turn 3 anchors to turn 3');
  assert.ok(typeof dispatched.durationMs === 'number' && dispatched.durationMs! >= 0, 'durationMs is a non-negative number');

  const turn3 = timeline.turns.find((item: SessionTimelineTurn) => item.turn === 3)!;
  assert.equal(turn3.returnedJobs!.length, 1, 'turn 3 merges the sub-task back');
  assert.equal(turn3.returnedJobs![0]!.jobId, prepared.job.jobId);

  // PRIVACY (S-9): the whole PR-T9 answer is serialized and scanned for every canary. The job's
  // `input` deliberately carried the prompt text, a `.env`-shaped value and a bearer token, so a leak
  // through the new childSessionId/returnTurn/branchKind/title fields would be caught here.
  const serialized = JSON.stringify(timeline);
  for (const canary of CANARIES) assert.equal(serialized.includes(canary), false, `the PR-T9 timeline must not contain ${canary}`);
});

test('PR-T9: a receipt that arrives after every turn has started anchors to the LAST turn', () => {
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:02:00.000Z', '2026-12-06T01:03:00.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // dispatched in turn 1, receipt lands well after turn 2 ended → the trunk's last turn owns it.
    { jobId: 'late', executionStatus: 'completed', createdAt: '2026-12-06T01:00:10.000Z', completedAt: '2026-12-06T09:00:00.000Z' },
  ]);
  const job = merged.turns[0]!.dispatchedJobs[0]!;
  assert.equal(job.returnTurn, 2, 'a receipt after the last turn anchors to the last turn, not dropped');
  assert.deepEqual(merged.turns[1]!.returnedJobs!.map(item => item.jobId), ['late']);
});

test('PR-T9: an OVERLAPPING window attributes returnTurn to the LAST matching turn, matching dispatch anchoring', () => {
  // Two turns overlap in [01:02:00, 01:03:00]; the dispatch rule takes the LAST match, so must the return.
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:04:00.000Z'),
    turn(2, '2026-12-06T01:02:00.000Z', '2026-12-06T01:03:00.000Z'),
    turn(3, '2026-12-06T01:05:00.000Z', '2026-12-06T01:06:00.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // completedAt 01:02:30 is inside BOTH turn 1 and turn 2 → the LAST matching turn (2) wins.
    { jobId: 'overlap', executionStatus: 'completed', createdAt: '2026-12-06T01:00:30.000Z', completedAt: '2026-12-06T01:02:30.000Z' },
  ]);
  assert.equal(merged.turns[0]!.dispatchedJobs[0]!.returnTurn, 2, 'overlap resolves to the last matching turn');
  assert.deepEqual(merged.turns[1]!.returnedJobs!.map(item => item.jobId), ['overlap']);
  assert.deepEqual(merged.turns[0]!.returnedJobs, [], 'the earlier overlapping turn does not also claim it');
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
    totalToolCalls: 0, totalTodoUpdates: 0, totalTodoCreated: 0, totalTodoUpdated: 0, totalTodoClosed: 0, totalTokens: 0 });

  // A query string is refused: this route takes no parameters, so accepting one would be a silent typo.
  assert.equal((await route.request(`/workbench/telemetry/sessions/${SESSION_ID}/timeline?limit=5`)).status, 400);
});

test('PR-T5: the walk is platform-independent — an all-frames codec yields the same bytes as a first-frame one', () => {
  const text = journalText();
  const compressed = multiFrameZstd(text, 6);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  // Emulate newer libzstd (the Linux CI codec): one decode of a slice returns EVERY frame it contains,
  // whereas the native macOS codec here returns only the first. This is the exact divergence that made
  // the old walk decode the tail three times and report 18 steps instead of 6.
  const allFrames: ZstdFrameDecoder = (slice, options) => {
    const starts: number[] = [];
    for (let at = slice.indexOf(magic); at >= 0; at = slice.indexOf(magic, at + 1)) starts.push(at);
    if (starts.length === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let total = 0;
    for (let index = 0; index < starts.length; index += 1) {
      const end = index + 1 < starts.length ? starts[index + 1]! : slice.length;
      const out = zstdDecompressSync(slice.subarray(starts[index]!, end), options);
      total += out.length;
      if (total > options.maxOutputLength) {
        const error = new Error('Cannot create a Buffer larger than maxOutputLength');
        (error as { code?: string }).code = 'ERR_BUFFER_TOO_LARGE';
        throw error;
      }
      parts.push(out);
    }
    return Buffer.concat(parts, total);
  };
  const firstFrameOnly = decompressZstdFrames(compressed);
  const decodedAll = decompressZstdFrames(compressed, SESSION_TIMELINE_MAX_BYTES, allFrames);
  assert.equal(decodedAll.toString('utf8'), firstFrameOnly.toString('utf8'),
    'both codec behaviours must reconstruct byte-identical journals');
  assert.deepEqual(decodedAll.toString('utf8').split('\n').filter(Boolean), text.split('\n').filter(Boolean));
  // The duplication regression, asserted directly: an all-frames codec must not triple the step count.
  assert.equal(parseSessionJournal(decodedAll.toString('utf8')).reduce((sum, turn) => sum + turn.steps, 0), 6);
});

// -------------------------------------------------------------------------------------------------
// PR-T6 S1: the walk must be linear on an all-frames codec, and the parsed journal must be cached
//
// The previous boundary scan decoded `offset..end` for EVERY candidate end. On a first-frame codec that
// stops at the first real end, but on newer libzstd (Linux) every intermediate slice decodes a prefix,
// so a 200-frame journal decoded ~N²/2 frame-bodies. The regression is asserted in the only unit that
// cannot be argued with: cumulative DECODED BYTES, measured by the codec itself.
// -------------------------------------------------------------------------------------------------

test('PR-T6 S1: an all-frames codec decodes a 200-frame journal in ≤3× its output, not O(N²)', () => {
  // 200 one-line frames, the shape a long coordinator journal actually has.
  const text = Array.from({ length: 200 }, (_, index) =>
    `${JSON.stringify({ type: 'step/start', seq: index + 1, data: { turn: index + 1, step: 1 } })}\n`).join('');
  const compressed = multiFrameZstd(text, 200);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  let decodedBytes = 0;
  // Emulate the Linux all-frames codec: one decode of `offset..end` returns EVERY whole frame in that
  // slice. This is the codec that made the old walk quadratic.
  const allFrames: ZstdFrameDecoder = (slice, options) => {
    const starts: number[] = [];
    for (let at = slice.indexOf(magic); at >= 0; at = slice.indexOf(magic, at + 1)) starts.push(at);
    if (starts.length === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let total = 0;
    for (let index = 0; index < starts.length; index += 1) {
      const end = index + 1 < starts.length ? starts[index + 1]! : slice.length;
      const out = zstdDecompressSync(slice.subarray(starts[index]!, end), options);
      decodedBytes += out.length;
      total += out.length;
      if (total > options.maxOutputLength) {
        const error = new Error('Cannot create a Buffer larger than maxOutputLength');
        (error as { code?: string }).code = 'ERR_BUFFER_TOO_LARGE';
        throw error;
      }
      parts.push(out);
    }
    return Buffer.concat(parts, total);
  };
  const decoded = decompressZstdFrames(compressed, SESSION_TIMELINE_MAX_BYTES, allFrames);
  assert.equal(decoded.toString('utf8'), text, 'every frame must still be reassembled in order');
  const ratio = decodedBytes / decoded.length;
  // The old scan decoded ~100× the output here; 3× leaves room for the one whole-file probe plus the
  // one first-frame probe while still failing any return to per-candidate tail decoding.
  assert.ok(decodedBytes <= decoded.length * 3,
    `decoded ${decodedBytes} bytes for ${decoded.length} output bytes (${ratio.toFixed(1)}×); the walk is not linear`);
});

test('PR-T6: a parsed journal is cached by (path, mtime, size, maxBytes) and invalidated by mtime or size', async (t) => {
  resetSessionTimelineCache();
  const f = await fixture(t);
  const text = journalText();
  const file = await f.writeJournal(SESSION_ID, text); // plain JSONL: the cache is codec-independent
  const build = (maxBytes?: number) => buildSessionTimeline({
    sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory, ...(maxBytes === undefined ? {} : { maxBytes }),
  });

  const first = build();
  assert.equal(first.available, true, first.reason);
  assert.equal(first.turns.length, 4);
  let stats = sessionTimelineCacheStats();
  assert.deepEqual({ hits: stats.hits, misses: stats.misses, size: stats.size }, { hits: 0, misses: 1, size: 1 });

  // A hit returns a DEFENSIVE COPY: mutating the answer must not poison the cached turns.
  const second = build();
  assert.deepEqual(second.turns, first.turns);
  stats = sessionTimelineCacheStats();
  assert.deepEqual({ hits: stats.hits, misses: stats.misses }, { hits: 1, misses: 1 });
  second.turns[0]!.steps = 999;
  second.turns[0]!.dispatchedJobs.push({ jobId: 'poison', traceId: 'poison', executionStatus: 'completed' });
  const third = build();
  assert.equal(third.turns[0]!.steps, first.turns[0]!.steps, 'a caller mutation must not change later reads');
  assert.deepEqual(third.turns[0]!.dispatchedJobs, []);
  stats = sessionTimelineCacheStats();
  assert.equal(stats.hits, 2);

  // mtime changes with the SAME size: different identity, so a miss.
  const before = await stat(file);
  await utimes(file, before.atime, new Date(before.mtimeMs + 5_000));
  build();
  stats = sessionTimelineCacheStats();
  assert.equal(stats.misses, 2, 'an mtime change must invalidate the cached parse');
  const mtimeAfter = (await stat(file)).mtimeMs;

  // size changes while mtime is pinned to the previous value: the key must still differ.
  await writeFile(file, `${text}\n`); // one extra newline: parse result unchanged, size +1
  await utimes(file, before.atime, new Date(mtimeAfter));
  build();
  stats = sessionTimelineCacheStats();
  assert.equal(stats.misses, 3, 'a size change must invalidate even when mtime is unchanged');

  // maxBytes is part of the identity: a different budget must not reuse the entry.
  build(SESSION_TIMELINE_MAX_BYTES - 1_024);
  stats = sessionTimelineCacheStats();
  assert.equal(stats.misses, 4, 'a different maxBytes must not hit the previous entry');
});

test('PR-T6: a custom decoder bypasses the cache so decode-count tests stay honest', async (t) => {
  resetSessionTimelineCache();
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, multiFrameZstd(journalText(), 4), 'session.v4.jsonl.zstd');
  let decodeCalls = 0;
  const counting: ZstdFrameDecoder = (slice, options) => { decodeCalls += 1; return zstdDecompressSync(slice, options); };
  const build = () => buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory, decode: counting });
  build();
  const firstCalls = decodeCalls;
  assert.ok(firstCalls > 0);
  build();
  assert.ok(decodeCalls > firstCalls, 'an injected decoder must run on every call, never a cached answer');
  const stats = sessionTimelineCacheStats();
  assert.deepEqual({ hits: stats.hits, misses: stats.misses, size: stats.size }, { hits: 0, misses: 0, size: 0 });
});

test('PR-T6: the journal cache is LRU-bounded, evicting the oldest entry at 64', async (t) => {
  resetSessionTimelineCache();
  const f = await fixture(t);
  const text = journalText();
  const ids = Array.from({ length: SESSION_TIMELINE_CACHE_LIMIT + 1 }, (_, index) => `session-cache-${String(index).padStart(2, '0')}`);
  for (const sessionId of ids) await f.writeJournal(sessionId, text);
  const build = (sessionId: string) => buildSessionTimeline({ sessionId, sessionsDirectory: f.sessionsDirectory });
  for (const sessionId of ids) assert.equal(build(sessionId).available, true);

  let stats = sessionTimelineCacheStats();
  assert.equal(stats.size, SESSION_TIMELINE_CACHE_LIMIT, 'the cache must never exceed its bound');
  assert.equal(stats.misses, ids.length);

  // The first session was the least-recently-used and must have been evicted: reading it again is a miss.
  assert.equal(build(ids[0]!).available, true);
  stats = sessionTimelineCacheStats();
  assert.equal(stats.misses, ids.length + 1, 'the oldest entry must be evicted, not retained');
  assert.equal(stats.size, SESSION_TIMELINE_CACHE_LIMIT);

  // The most recent session is still a hit (the just-re-read first entry is now the newest).
  assert.equal(build(ids.at(-1)!).available, true);
  stats = sessionTimelineCacheStats();
  assert.equal(stats.hits, 1);
});

// ---------------------------------------------------------------------------------------------
// PR-T7: readDshSessionMetadata — only cwd + latest session/title, never transcript content
// ---------------------------------------------------------------------------------------------

const META_SESSION = 'session-meta-aaaaaaaa-0000-0000-0000-000000000001';
const META_CWD = '/Users/scott/project/oneacp';

function metadataJournal(opts: { cwd?: string; titles?: string[]; canary?: boolean } = {}): string {
  const lines: string[] = [];
  if (opts.cwd !== undefined) {
    lines.push(JSON.stringify({ type: 'session', version: 4, id: META_SESSION, cwd: opts.cwd, agentPreset: 'standard' }));
  }
  for (const title of opts.titles ?? []) {
    lines.push(JSON.stringify({ type: 'session/title', data: { title } }));
  }
  if (opts.canary !== false) {
    // A full transcript's canaries: none of these may ever appear in the metadata answer.
    lines.push(JSON.stringify({ type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: PROMPT_TEXT }] } } }));
    lines.push(JSON.stringify({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] } } }));
    lines.push(JSON.stringify({ type: 'tool/result', data: { result: `${TOOL_ARG} ${TOOL_RESULT} ${SECRET}` } }));
    lines.push(`not json at all\n`);
  }
  return `${lines.join('\n')}\n`;
}

test('PR-T7: readDshSessionMetadata extracts cwd and the LATEST session/title only', async t => {
  const f = await fixture(t);
  await f.writeJournal(META_SESSION, metadataJournal({
    cwd: META_CWD,
    titles: ['first title', '中间标题\nwith newline/control\u0007 chars  ', 'final title'],
  }));
  resetSessionMetadataCache();
  const meta = readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(meta.cwd, META_CWD);
  assert.equal(meta.title, 'final title', 'the LAST session/title wins');
  // Control characters are stripped and the string is trimmed.
  const dirty = readDshSessionMetadata('session-meta-aaaaaaaa-0000-0000-0000-000000000099', { sessionsDirectory: f.sessionsDirectory });
  assert.deepEqual(dirty, {}, 'unknown session is fail-open {}');
});

test('PR-T7: readDshSessionMetadata never leaks user/assistant text or tool results', async t => {
  const f = await fixture(t);
  await f.writeJournal(META_SESSION, metadataJournal({ cwd: META_CWD, titles: ['titled'] }));
  resetSessionMetadataCache();
  const meta = readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  const serialized = JSON.stringify(meta);
  for (const canary of [PROMPT_TEXT, ASSISTANT_TEXT, TOOL_ARG, TOOL_RESULT, SECRET]) {
    assert.equal(serialized.includes(canary), false, `metadata must not contain ${canary}`);
  }
});

test('PR-T7: metadata reads are cached, and an mtime/size change invalidates the entry', async t => {
  const f = await fixture(t);
  await f.writeJournal(META_SESSION, metadataJournal({ cwd: '/first/cwd', titles: ['one'] }));
  resetSessionMetadataCache();
  resetSessionTimelineCache();

  assert.equal(sessionMetadataCacheStats().misses, 0);
  const first = readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(first.cwd, '/first/cwd');
  assert.equal(sessionMetadataCacheStats().misses, 1);
  assert.equal(sessionMetadataCacheStats().hits, 0);

  // A second read of the identical file is served from the cache.
  const second = readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.deepEqual(second, first);
  assert.equal(sessionMetadataCacheStats().hits, 1);

  // Rewriting the journal (new size) invalidates the (path, mtime, size) entry.
  await f.writeJournal(META_SESSION, metadataJournal({ cwd: '/second/cwd', titles: ['two'] }));
  const third = readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(third.cwd, '/second/cwd');
  assert.equal(sessionMetadataCacheStats().misses, 2, 'a changed journal must be re-read');
});

// ---------------------------------------------------------------------------------------------
// PR-T7: resolveCanonicalWorkspace — live git worktree + deleted worktree path fallback
// ---------------------------------------------------------------------------------------------

test('PR-T7: resolveCanonicalWorkspace folds a live git worktree back into its main workspace', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-live-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Build the REAL git layout: <root>/.git/worktrees/<name>/commondir -> ../..
  const gitBase = join(root, '.git');
  const worktreeGitdir = join(gitBase, 'worktrees', 'tw1');
  await mkdir(worktreeGitdir, { recursive: true });
  await writeFile(join(worktreeGitdir, 'commondir'), '../..\n');
  await writeFile(join(worktreeGitdir, 'gitdir'), `${worktreeGitdir}\n`);
  // The linked worktree is a separate directory whose `.git` is a FILE pointing at the gitdir.
  const worktreeDir = join(root, 'linked-worktree');
  await mkdir(worktreeDir, { recursive: true });
  await writeFile(join(worktreeDir, '.git'), `gitdir: ${worktreeGitdir}\n`);

  resetCanonicalWorkspaceCache();
  const canonicalRoot = realpathSync(root);
  const ws = resolveCanonicalWorkspace(join(worktreeDir, 'sub/dir'));
  assert.equal(ws.isWorktree, true, 'a live linked worktree is a worktree');
  assert.equal(ws.workspacePath, canonicalRoot);
  assert.equal(ws.workspaceLabel, canonicalRoot.split('/').filter(Boolean).pop());
});

test('PR-T7: resolveCanonicalWorkspace strips deleted historical worktree paths to the project root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-deleted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  resetCanonicalWorkspaceCache();
  const canonicalRoot = realpathSync(root);
  const labels = ['.1agents/worktrees/telemetry-pr-t6', '.1agents/runtime/worktrees/pr-x', '.agents/worktrees/a', '.claude/worktrees/b', '.worktrees/c'];
  for (const suffix of labels) {
    const path = join(root, suffix, 'some/deep/file.md');
    const ws = resolveCanonicalWorkspace(path);
    assert.equal(ws.isWorktree, true, `${suffix} is a worktree`);
    assert.equal(ws.workspacePath, canonicalRoot, `${suffix} folds back to the project root`);
  }
  // A plain project path is its own workspace, and not a worktree.
  const plain = resolveCanonicalWorkspace(join(root, 'packages', 'service'));
  assert.equal(plain.isWorktree, false);
  assert.equal(plain.workspacePath, join(root, 'packages', 'service'));
});

test('PR-T7: resolveCanonicalWorkspace normalizes trailing separators', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-slash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  resetCanonicalWorkspaceCache();
  // realpath normalizes macOS' `/var` symlink to `/private/var`; the assertion must match the canonical form.
  const canonical = realpathSync(root);
  const ws = resolveCanonicalWorkspace(`${root}///`);
  assert.equal(ws.workspacePath, canonical);
  assert.equal(ws.isWorktree, false);
});

test('PR-T7 (S6/S10): .git directory stops upward walk so subdirs fold to repo root and nested repos stay isolated', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-gitdir-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalRoot = realpathSync(root);
  // Outer main repo + live worktree
  const outerGit = join(root, '.git');
  const wtGitdir = join(outerGit, 'worktrees', 'wt1');
  await mkdir(wtGitdir, { recursive: true });
  await writeFile(join(wtGitdir, 'commondir'), '../..\n');
  const wtDir = join(root, 'wt1');
  await mkdir(join(wtDir, 'packages', 'service'), { recursive: true });
  await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitdir}\n`);
  // Normal subdirectory inside outer repo collapses to outer repo root (not 'service')
  const normalSub = join(root, 'packages', 'service');
  await mkdir(normalSub, { recursive: true });
  // Independent git repo nested INSIDE the worktree (has its own .git DIRECTORY)
  const innerRepo = join(wtDir, 'vendor', 'inner-repo');
  await mkdir(join(innerRepo, '.git'), { recursive: true });
  await mkdir(join(innerRepo, 'src'), { recursive: true });

  resetCanonicalWorkspaceCache();
  const fromNormalSub = resolveCanonicalWorkspace(normalSub);
  assert.equal(fromNormalSub.isWorktree, false);
  assert.equal(fromNormalSub.workspacePath, canonicalRoot, 'normal repo subdir folds to repo root');

  const fromInner = resolveCanonicalWorkspace(join(innerRepo, 'src'));
  assert.equal(fromInner.isWorktree, false, 'nested repo with its own .git dir is not a worktree of outer');
  assert.equal(fromInner.workspacePath, realpathSync(innerRepo), 'nested .git dir stops upward walk');
});

test('PR-T7 (S7): malicious commondir escaping outside a .git directory is rejected', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-commondir-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const badGitdir = join(root, 'fake-gitdir');
  await mkdir(badGitdir, { recursive: true });
  await writeFile(join(badGitdir, 'commondir'), '../../../../..\n');
  const wtDir = join(root, 'wt-bad');
  await mkdir(wtDir, { recursive: true });
  await writeFile(join(wtDir, '.git'), `gitdir: ${badGitdir}\n`);

  resetCanonicalWorkspaceCache();
  const ws = resolveCanonicalWorkspace(wtDir);
  assert.equal(ws.isWorktree, false, 'escaping commondir must not fold into arbitrary ancestor');
  assert.equal(ws.workspacePath, realpathSync(wtDir));
});

test('PR-T8: todo/write events compute created, updated and closed deltas without leaking todo prose', () => {
  const secretTodo = 'SECRET_TODO_PROSE_NEVER_LEAK_98765';
  const lines = [
    JSON.stringify({ type: 'turn/start', time: '2026-12-06T01:00:00.000Z', data: { turn: 1 } }),
    // Write 1: create 3 items (1 in_progress, 2 pending)
    JSON.stringify({ type: 'todo/write', time: '2026-12-06T01:00:05.000Z', data: { todos: [
      { content: secretTodo, status: 'in_progress' },
      { content: 'step two', status: 'pending' },
      { content: 'step three', status: 'pending' },
    ] } }),
    // Write 2: close first (in_progress → completed), update second (pending → in_progress), third unchanged
    JSON.stringify({ type: 'todo/write', time: '2026-12-06T01:00:10.000Z', data: { todos: [
      { content: secretTodo, status: 'completed' },
      { content: 'step two', status: 'in_progress' },
      { content: 'step three', status: 'pending' },
    ] } }),
    JSON.stringify({ type: 'turn/end', time: '2026-12-06T01:00:20.000Z', data: { turn: 1, reason: { kind: 'completed' } } }),
    JSON.stringify({ type: 'turn/start', time: '2026-12-06T01:01:00.000Z', data: { turn: 2 } }),
    // Write 3 (Turn 2): close second via completed, remove open third (counts as closed), add a 4th item already done
    JSON.stringify({ type: 'todo/write', time: '2026-12-06T01:01:05.000Z', data: { todos: [
      { content: secretTodo, status: 'completed' },
      { content: 'step two', status: 'completed' },
      { content: 'step four', status: 'done' },
    ] } }),
    JSON.stringify({ type: 'turn/end', time: '2026-12-06T01:01:10.000Z', data: { turn: 2, reason: { kind: 'completed' } } }),
  ].join('\n');

  const turns = parseSessionJournal(lines);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.todoCreated, 3, 'turn 1 created 3 todos');
  assert.equal(turns[0]!.todoUpdated, 1, 'turn 1 moved step two pending → in_progress');
  assert.equal(turns[0]!.todoClosed, 1, 'turn 1 completed item 1');
  assert.equal(turns[0]!.todoUpdates, 6, 'legacy cumulative item count stays intact');

  assert.equal(turns[1]!.todoCreated, 1, 'turn 2 created step four');
  assert.equal(turns[1]!.todoUpdated, 0, 'turn 2 had no non-closing status update');
  assert.equal(turns[1]!.todoClosed, 3, 'turn 2 closed step two (completed), step three (removed while open), step four (created done)');

  const merged = mergeSessionTimelineWithJobs(turns, []);
  assert.equal(merged.summary.totalTodoCreated, 4);
  assert.equal(merged.summary.totalTodoUpdated, 1);
  assert.equal(merged.summary.totalTodoClosed, 4);
  // Privacy canary: todo prose must NEVER appear anywhere in the serialized timeline.
  assert.equal(JSON.stringify(merged).includes(secretTodo), false);
});
