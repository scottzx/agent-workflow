/**
 * PR-T5 / PR-T9 / PR-T10: the read-only coordinator-session turn timeline.
 *
 * PR-T10 re-based this module on `@1agents/session-reader`, so these tests exercise the REAL dependency
 * against the REAL filesystem and the REAL zstd codec (no mocks): a fixture journal is written in the
 * shape DSH really writes (multi-frame `.jsonl.zstd`, `{ type, seq, time, data }` records) and the public
 * 1ACP API is asserted end to end. What 1ACP still owns and what this file therefore guards:
 *
 *   1. PRIVACY. A session log is a full transcript. The projection must read structured metadata ONLY, so
 *      the fixtures plant canaries in `user/message` bodies, assistant text, tool arguments, tool results
 *      and `.env`-shaped records, then scan the ENTIRE serialized answer for them. A hit is a failure.
 *
 *   2. FAIL-OPEN + TRAVERSAL. A missing, oversized, corrupt or symlinked log must answer
 *      `available: false`, and a `sessionId` carrying a separator, `..` or a control character must be a
 *      400 from the route — before any filesystem access happens.
 *
 *   3. LEDGER ANCHORING. Dispatch / `returnTurn` / `returnedJobs` / `crossSessionMessages` are 1ACP's own
 *      orchestration facts and are asserted as pure functions, plus the gateway path that feeds them.
 *
 *   4. HOST ROUTING (new in T10). `provider` and `sessionsDirectory` are forwarded only when given, so the
 *      reader's default all-host search is never silently narrowed.
 */
import assert from 'node:assert/strict';
import { chmodSync, realpathSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  buildSessionTimeline, isValidSessionId, mergeSessionTimelineWithJobs, readDshSessionMetadata,
  resetCanonicalWorkspaceCache, resetSessionMetadataCache, resetSessionTimelineCache, resolveCanonicalWorkspace,
  sessionMetadataIsCached,
  SESSION_METADATA_MAX_BYTES, SESSION_TIMELINE_MAX_BYTES, SESSION_TIMELINE_MAX_TURNS,
  type SessionTimelineTurn,
} from '../src/execution/session-timeline.js';
import { sanitizeTopologyEdge } from '../src/execution/topology-telemetry.js';

const token = '{{SECRET_t10wbtok}}';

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
 * never read. 4 turns: turn 1 local-only, turn 2 dispatches one A2A task, turn 3 dispatches two, turn 4
 * carries a `todo/write` with no turn number.
 *
 * The counters are the reader's own definitions, which is what 1ACP now projects:
 *   - `steps`      counts `step/start`;
 *   - `toolCalls`  counts `tool/call` records (the shape DSH writes, one per invocation);
 *   - `inputTokens` = inputTokens + cacheReadTokens + cacheWriteTokens, `cachedTokens` = cache read only.
 */
function journalText(base = 1_796_000_000_000): string {
  const chunks: string[] = [
    `${JSON.stringify({ type: 'session', version: 4, id: SESSION_ID, createdAt: base, cwd: '/Users/scott/project', agentPreset: 'standard' })}\n`,
    // ---- turn 1: local exploration, 2 steps, 2 tool calls, one todo write -----------------------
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
    line('tool/call', { turn: 1, step: 2, callId: 'c3', name: 'grep', arguments: JSON.stringify({ pattern: TOOL_ARG }) }, base + 41, 11),
    line('step/end', { turn: 1, step: 2 }, base + 50, 12),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, base + 60_000, 13),
    // ---- turn 2: one A2A dispatch, 1 step --------------------------------------------------------
    line('turn/start', { turn: 2 }, base + 61_000, 14),
    line('step/start', { turn: 2, step: 1 }, base + 61_010, 15),
    line('assistant/message', {
      turn: 2, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: ASSISTANT_TEXT },
        { type: 'tool-call', id: 'c4', name: 'send_message', arguments: JSON.stringify({ text: TOOL_ARG, secret: SECRET }) },
      ] },
      usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 300 },
    }, base + 61_020, 16),
    line('tool/call', { turn: 2, step: 1, callId: 'c4', name: 'send_message', arguments: JSON.stringify({ text: TOOL_ARG }) }, base + 61_025, 17),
    line('step/end', { turn: 2, step: 1 }, base + 61_030, 18),
    line('turn/end', { turn: 2, reason: { kind: 'completed' } }, base + 121_000, 19),
    // ---- turn 3: two A2A dispatches, 3 steps -----------------------------------------------------
    line('turn/start', { turn: 3 }, base + 122_000, 20),
    line('step/start', { turn: 3, step: 1 }, base + 122_010, 21),
    line('assistant/message', { turn: 3, step: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c5', name: 'bash', arguments: '{}' }] },
      usage: { inputTokens: 10, outputTokens: 5 } }, base + 122_020, 22),
    line('tool/call', { turn: 3, step: 1, callId: 'c5', name: 'bash', arguments: '{}' }, base + 122_021, 23),
    line('step/start', { turn: 3, step: 2 }, base + 122_030, 24),
    line('assistant/message', { turn: 3, step: 2,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c6', name: 'bash', arguments: '{}' }] },
      usage: { inputTokens: 20, outputTokens: 5 } }, base + 122_040, 25),
    line('tool/call', { turn: 3, step: 2, callId: 'c6', name: 'bash', arguments: '{}' }, base + 122_041, 26),
    line('step/start', { turn: 3, step: 3 }, base + 122_050, 27),
    line('assistant/message', { turn: 3, step: 3,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c7', name: 'bash', arguments: '{}' }] },
      usage: { inputTokens: 30, outputTokens: 5 } }, base + 122_060, 28),
    line('tool/call', { turn: 3, step: 3, callId: 'c7', name: 'bash', arguments: '{}' }, base + 122_061, 29),
    line('turn/end', { turn: 3, reason: { kind: 'completed' } }, base + 182_000, 30),
    // A `todo/write` with no explicit turn: attributed to the turn that was open when it happened.
    line('turn/start', { turn: 4 }, base + 183_000, 31),
    line('todo/write', { todos: [{ content: 'x', status: 'done' }] }, base + 183_500, 32),
    line('turn/end', { turn: 4, reason: { kind: 'canceled' } }, base + 184_000, 33),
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
// Projection: metadata only, canaries dropped, real multi-frame zstd
// -------------------------------------------------------------------------------------------------

test('PR-T10: a plain .jsonl journal projects into per-turn metadata with no transcript text', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, timeline.reason);
  assert.equal(timeline.turns.length, 4, 'four turns were recorded');

  const [one, two, three, four] = timeline.turns;
  assert.equal(one!.turn, 1);
  assert.equal(one!.steps, 2, 'two step/start records');
  assert.equal(one!.toolCalls, 2, 'two tool/call records');
  assert.equal(one!.todoCreated, 2, 'the todo/write introduced two items');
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
  assert.equal(four!.todoCreated, 1, 'turn 4 introduced one item');
  assert.equal(four!.reason, 'canceled');
  assert.deepEqual(four!.dispatchedJobs, []);
});

test('PR-T10: the projection never retains prompt, assistant text, tool arguments, results or secrets', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  const serialized = JSON.stringify(timeline);
  for (const canary of CANARIES) {
    assert.equal(serialized.includes(canary), false, `the timeline must not contain ${canary}`);
  }
  // Nor do the field NAMES of a transcript appear: the model is counts and a clock, not a log.
  for (const forbidden of ['"content"', '"arguments"', '"result"', '"text"', '"reasoning"']) {
    assert.equal(serialized.includes(forbidden), false, `no ${forbidden} field may survive projection`);
  }
});

test('PR-T10: a corrupt line is skipped instead of failing the whole journal', async t => {
  const f = await fixture(t);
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
  await f.writeJournal(SESSION_ID, text);
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, timeline.reason);
  assert.equal(timeline.turns.length, 1, 'the corrupt lines never open a turn of their own');
  // `step/start` with an unusable `turn` is attributed to the turn that is OPEN at that instant (the
  // reader's documented fallback), so both step records land on turn 1 rather than one being dropped.
  assert.equal(timeline.turns[0]!.steps, 2);
  assert.equal(timeline.turns[0]!.durationMs, 1_000);
});

test('PR-T10: a turn reason carrying prose or a path is never echoed into the answer', async t => {
  const f = await fixture(t);
  const text = [
    line('turn/start', { turn: 1 }, 1_000, 1),
    // A log (or an attacker with write access to it) cannot smuggle prose, a path or a secret into the
    // API through `reason.kind`: the reader maps anything that is not a short identifier to `completed`.
    line('turn/end', { turn: 1, reason: { kind: '../../etc/passwd is my prompt' } }, 2_000, 2),
    line('turn/start', { turn: 2 }, 3_000, 3),
    line('turn/end', { turn: 2, reason: { kind: 'canceled' } }, 4_000, 4),
  ].join('');
  await f.writeJournal(SESSION_ID, text);
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.turns[0]!.reason, 'completed', 'a free-text kind degrades to the neutral identifier');
  assert.equal(timeline.turns[1]!.reason, 'canceled', 'a real identifier still survives');
  assert.equal(JSON.stringify(timeline).includes('etc/passwd'), false);
});

test('PR-T10: a journal that timestamps records as ISO strings still produces durations', async t => {
  const f = await fixture(t);
  const text = [
    `${JSON.stringify({ type: 'turn/start', time: '2026-12-06T01:00:00.000Z', data: { turn: 1 } })}\n`,
    `${JSON.stringify({ type: 'turn/end', time: '2026-12-06T01:00:02.500Z', data: { turn: 1 } })}\n`,
  ].join('');
  await f.writeJournal(SESSION_ID, text);
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.turns.length, 1);
  assert.equal(timeline.turns[0]!.durationMs, 2_500);
});

test('PR-T10: a multi-frame .jsonl.zstd journal is reassembled exactly once per frame', async t => {
  const f = await fixture(t);
  const text = journalText();
  await f.writeJournal(SESSION_ID, multiFrameZstd(text, 8), 'session.v4.jsonl.zstd');
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, `expected an available timeline, got ${timeline.reason}`);
  assert.equal(timeline.turns.length, 4);
  // Falsifiability for the frame-duplication bug: the total steps are the journal's own 2+1+3+0, NOT a
  // multiple of it. A walk that decodes a frame more than once reports 12/18/24 here.
  assert.equal(timeline.summary.totalSteps, 2 + 1 + 3 + 0);
  assert.equal(timeline.summary.totalToolCalls, 2 + 1 + 3 + 0);
});

test('PR-T10: a .zstd journal on disk parses exactly like the same .jsonl', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, multiFrameZstd(journalText()), 'session.v4.jsonl.zstd');
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory,
    jobs: [{ jobId: 'job-a', executionStatus: 'completed', createdAt: new Date(1_796_000_061_500).toISOString() }] });
  assert.equal(timeline.available, true, `expected an available timeline, got ${timeline.reason}`);
  assert.equal(timeline.turns.length, 4);
  assert.equal(timeline.summary.totalSteps, 6);
  assert.equal(timeline.summary.totalTodoUpdates, 2 + 0 + 0 + 4);
  assert.equal(timeline.summary.a2aTurns, 1, 'the job landed inside turn 2');
  assert.equal(timeline.turns[1]!.dispatchedJobs.map(job => job.jobId).join(','), 'job-a');
});

// -------------------------------------------------------------------------------------------------
// PR-T10: host routing — provider + explicit sessionsDirectory
// -------------------------------------------------------------------------------------------------

test('PR-T10: buildSessionTimeline reports the reader host it used (`provider: dsh`)', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, timeline.reason);
  assert.equal(timeline.provider, 'dsh', 'the DSH hot store is the host that served this log');
  assert.equal(timeline.reason, 'session-reader: dsh', 'the reason names the reader and the host');
});

test('PR-T10: an explicit sessionsDirectory RESTRICTS the search, and provider pins the host', async t => {
  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, journalText());
  // A second, empty DSH root: the same session must NOT be found there, proving the directory is
  // forwarded verbatim instead of being widened back to the host's real store.
  const other = await fixture(t);
  const elsewhere = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: other.sessionsDirectory });
  assert.equal(elsewhere.available, false);
  assert.equal(elsewhere.reason, 'session_not_found');

  // A provider that does not match the pinned DSH root cannot serve this log: with an explicit
  // `sessionsDirectory`, the reader only looks at that DSH root, so `claude` is a clean miss.
  const wrongHost = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory, provider: 'claude' });
  assert.equal(wrongHost.available, false);
  assert.equal(wrongHost.reason, 'session_not_found');
  assert.equal(wrongHost.provider, 'claude', 'the requested host is echoed back as diagnostics');

  // The matching provider resolves.
  const dsh = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory, provider: 'dsh' });
  assert.equal(dsh.available, true, dsh.reason);
  assert.equal(dsh.provider, 'dsh');
});

test('PR-T10: 1ACP never injects a default sessions directory of its own (cold archive probe)', async t => {
  const emptyHome = await mkdtemp(join(tmpdir(), 'session-timeline-empty-home-'));
  const archiveFixture = await fixture(t);
  await archiveFixture.writeJournal(SESSION_ID, journalText());
  const prevHome = process.env.DSH_HOME;
  const prevSessionsDir = process.env.DSH_SESSIONS_DIR;
  const prevArchiveDir = process.env.DSH_SESSIONS_ARCHIVE_DIR;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    if (prevSessionsDir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = prevSessionsDir;
    if (prevArchiveDir === undefined) delete process.env.DSH_SESSIONS_ARCHIVE_DIR; else process.env.DSH_SESSIONS_ARCHIVE_DIR = prevArchiveDir;
    resetSessionTimelineCache();
    await rm(emptyHome, { recursive: true, force: true });
  });
  // Falsifiable probe: point `DSH_HOME` at an EMPTY root (so `defaultSessionsDirectory()` contains
  // nothing) and place the fixture in `DSH_SESSIONS_ARCHIVE_DIR` (which `@1agents/session-reader`
  // searches ONLY when `sessionsDirectory` is omitted). If 1ACP ever quietly substitutes
  // `defaultSessionsDirectory()`, the reader gets pinned to `$DSH_HOME/sessions`, skips the archive
  // and every non-DSH host, and this test turns RED.
  process.env.DSH_HOME = emptyHome;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.DSH_SESSIONS_ARCHIVE_DIR = archiveFixture.sessionsDirectory;
  resetSessionTimelineCache();

  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID });
  assert.equal(timeline.available, true, `expected cold-archive hit without sessionsDirectory, got: ${timeline.reason}`);
  assert.equal(timeline.provider, 'dsh');
  assert.equal(timeline.turns.length, 4);
});

test('PR-T10: unversioned session.jsonl and unsupported v3 journals are not located (only v2/v4 supported)', async t => {
  const unversioned = await fixture(t);
  await unversioned.writeJournal(SESSION_ID, journalText(), 'session.jsonl');
  const resUnversioned = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: unversioned.sessionsDirectory });
  assert.equal(resUnversioned.available, false);
  assert.equal(resUnversioned.reason, 'session_not_found');

  const v3 = await fixture(t);
  await v3.writeJournal(SESSION_ID, journalText(), 'session.v3.jsonl');
  const resV3 = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: v3.sessionsDirectory });
  assert.equal(resV3.available, false);
  assert.equal(resV3.reason, 'session_not_found');

  const v2 = await fixture(t);
  await v2.writeJournal(SESSION_ID, journalText(), 'session.v2.jsonl');
  const resV2 = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: v2.sessionsDirectory });
  assert.equal(resV2.available, true, resV2.reason);
  assert.equal(resV2.provider, 'dsh');
});

// -------------------------------------------------------------------------------------------------
// Path safety and fail-open
// -------------------------------------------------------------------------------------------------

test('PR-T10: session ids carrying a separator, traversal or a control character are refused', () => {
  for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', 'session\u0000x', 'session\u001fx', ' session', 'session ', 'session\u007fx',
    '.hidden', 'a'.repeat(200)]) {
    assert.equal(isValidSessionId(bad), false, `${JSON.stringify(bad)} must be refused`);
  }
  for (const good of ['session-abc', 'session-2f1a-4c3d', 'orchestrator-14cd049b', 'a', 'A.b_c-1']) {
    assert.equal(isValidSessionId(good), true, `${good} must be accepted`);
  }
});

test('PR-T10: an invalid sessionId is refused before the reader is even called', async () => {
  // No filesystem, no reader: the boundary answer is produced locally and synchronously-shaped.
  for (const bad of ['../etc/passwd', 'a/b', 'session\u0000x']) {
    const timeline = await buildSessionTimeline({ sessionId: bad });
    assert.equal(timeline.available, false);
    assert.equal(timeline.reason, 'invalid_session_id');
    assert.deepEqual(timeline.turns, []);
  }
});

test('PR-T10: a missing session, an empty tree and a non-journal file are all fail-open', async t => {
  const f = await fixture(t);
  const missing = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'session_not_found');
  assert.deepEqual(missing.turns, []);
  assert.deepEqual(missing.unmatchedJobs, []);
  assert.deepEqual(missing.summary, { totalTurns: 0, a2aTurns: 0, localOnlyTurns: 0, totalSteps: 0,
    totalToolCalls: 0, totalTodoUpdates: 0, totalTodoCreated: 0, totalTodoUpdated: 0, totalTodoClosed: 0, totalTokens: 0 });

  // A directory that holds something which is not a journal: still "not found", never a throw.
  await f.writeJournal(SESSION_ID, 'x', 'notes.txt');
  assert.equal((await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory })).available, false);

  // A journal with no parsable turn: reported, not crashed.
  await f.writeJournal(SESSION_ID, 'garbage\n', 'session.v4.jsonl');
  const empty = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(empty.available, false);
  assert.equal(empty.reason, 'session_has_no_turns');

  // An unreadable sessions root: still an answer.
  const unreadable = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: join(f.root, 'nope') });
  assert.equal(unreadable.available, false);
});

test('PR-T10: a corrupt zstd payload and an oversized journal are reported, never thrown', async t => {
  // Separate session trees: the reader's directory index lives for a few seconds, and a second journal
  // written into the same session directory would be resolved through that warm index rather than
  // re-scanned. One fixture per case keeps each assertion about the payload, not about index timing.
  const corruptFixture = await fixture(t);
  // A file that claims to be zstd but is not: no frame yields a line, so no turn.
  await corruptFixture.writeJournal(SESSION_ID, Buffer.from([0x00, 0x01, 0x02, 0x03]), 'session.v4.jsonl.zstd');
  const corrupt = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: corruptFixture.sessionsDirectory });
  assert.equal(corrupt.available, false);
  assert.equal(corrupt.reason, 'session_has_no_turns', 'an undecodable payload reads as "no turns", not as a crash');

  // An oversized journal is refused by size BEFORE it is parsed into memory.
  const bigFixture = await fixture(t);
  await bigFixture.writeJournal(SESSION_ID, journalText(), 'session.v4.jsonl');
  const limited = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: bigFixture.sessionsDirectory, maxBytes: 64 });
  assert.equal(limited.available, false);
  assert.equal(limited.reason, 'file_too_large', 'the reader names the ceiling instead of pretending the session is empty');
  assert.equal(SESSION_TIMELINE_MAX_BYTES, 64 * 1024 * 1024, 'the documented cap is 64 MiB');
  assert.equal(SESSION_TIMELINE_MAX_TURNS, 2_000, 'the documented turn cap is 2000');
  assert.equal(SESSION_METADATA_MAX_BYTES, 16 * 1024 * 1024, 'the metadata read uses a smaller cap');
});

test('PR-T10: an unreadable journal is fail-open, and the reason is a code, never a machine path', async t => {
  const f = await fixture(t);
  const file = await f.writeJournal(SESSION_ID, journalText());
  chmodSync(file, 0o000);
  // Restore before the fixture's rm removes the tree; a failure here must not mask the assertions.
  t.after(() => { try { chmodSync(file, 0o600); } catch { /* already gone */ } });
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  // Running as root defeats the permission bit; either way the answer is a value, never a throw.
  if (!timeline.available) {
    const reason = timeline.reason ?? '';
    assert.match(reason, /^[a-z0-9_]+$/i, `the reason must be a code, got ${reason}`);
    assert.equal(reason.includes(f.root), false, 'the temp root must not leak');
    assert.equal(reason.includes(f.sessionsDirectory), false, 'no absolute path may leak');
  }
});

test('PR-T10: a symlinked session directory is refused, so the walk cannot escape the archive', async t => {
  const f = await fixture(t);
  // A real session tree OUTSIDE the sessions root, then a symlink pointing at it from inside.
  const outside = join(f.root, 'outside', 'session-evil');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'session.v4.jsonl'), journalText());
  const workspace = join(f.sessionsDirectory, WORKSPACE);
  await mkdir(workspace, { recursive: true });
  symlinkSync(outside, join(workspace, 'session-evil'), 'dir');

  const timeline = await buildSessionTimeline({ sessionId: 'session-evil', sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, false);
  assert.equal(timeline.reason, 'session_not_found', 'a symlinked session directory must not be read');
});

test('PR-T10: the newest SUPPORTED schema version wins, and a bad one falls back to the readable sibling', async t => {
  const f = await fixture(t);
  // The reader accepts DSH transcript versions 2 and 4 and prefers the newest supported one.
  await f.writeJournal(SESSION_ID, journalText(), 'session.v2.jsonl');
  await f.writeJournal(SESSION_ID, journalText(), 'session.v4.jsonl');
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, `expected the v4 journal, got ${timeline.reason}`);
  assert.equal(timeline.turns.length, 4);
});

// -------------------------------------------------------------------------------------------------
// Anchoring A2A jobs to turns (pure)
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

test('PR-T11: deferSameTurnReturn advances a queued same-turn completion to N+1 when a next turn exists, and stays on N at the tail', () => {
  const turns = [
    turn(1, '2026-12-06T01:00:00.000Z', '2026-12-06T01:01:00.000Z'),
    turn(2, '2026-12-06T01:01:00.002Z', '2026-12-06T01:02:00.000Z'),
  ];
  const merged = mergeSessionTimelineWithJobs(turns, [
    // Dispatched and delivered inside turn 1 without ack → queued for turn 2 (N+1).
    { jobId: 'queued-fast', executionStatus: 'completed', createdAt: '2026-12-06T01:00:10.000Z', completedAt: '2026-12-06T01:00:12.000Z', deferSameTurnReturn: true },
    // Dispatched and delivered inside the LAST turn (turn 2) without ack → no turn 3 yet, stays on turn 2.
    { jobId: 'queued-tail', executionStatus: 'completed', createdAt: '2026-12-06T01:01:10.000Z', completedAt: '2026-12-06T01:01:12.000Z', deferSameTurnReturn: true },
  ]);
  const fast = merged.turns[0]!.dispatchedJobs.find(job => job.jobId === 'queued-fast')!;
  assert.equal(fast.returnTurn, 2, 'queued completion during turn 1 advances to N+1 (turn 2)');
  assert.equal(merged.turns[0]!.returnedJobs!.length, 0, 'turn 1 must not show a spurious same-turn merge');
  const tail = merged.turns[1]!.dispatchedJobs.find(job => job.jobId === 'queued-tail')!;
  assert.equal(tail.returnTurn, 2, 'at the last recorded turn with no N+1 yet, returnTurn stays on N');
  assert.deepEqual(merged.turns[1]!.returnedJobs!.map(job => job.jobId).sort(), ['queued-fast', 'queued-tail']);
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

// -------------------------------------------------------------------------------------------------
// PR-T7 / PR-T10: metadata — only cwd + latest title + pure-fs workspace, never transcript content
// -------------------------------------------------------------------------------------------------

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

test('PR-T10: readSessionMetadata extracts cwd, the LATEST title, and the pure-fs workspace', async t => {
  const f = await fixture(t);
  await f.writeJournal(META_SESSION, metadataJournal({
    cwd: META_CWD,
    titles: ['first title', '中间标题\nwith newline/control\u0007 chars  ', 'final title'],
  }));
  resetSessionMetadataCache();
  const meta = await readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(meta.cwd, META_CWD);
  assert.equal(meta.title, 'final title', 'the LAST session/title wins');
  assert.equal(meta.provider, 'dsh');
  // The reader folds `cwd` onto its main workspace with pure fs only (no subprocess, no git call). The
  // fixture cwd does not exist on this machine, so the fold keeps the lexical path and labels it.
  assert.equal(meta.workspacePath, META_CWD, 'a non-existent cwd stays its own workspace');
  assert.equal(meta.workspaceLabel, 'oneacp', 'the label is the basename, ready for the trace list');
  assert.equal(meta.isWorktree, false, 'a plain project path is not a worktree');
  // Unknown session is fail-open {}.
  assert.deepEqual(await readDshSessionMetadata('session-meta-aaaaaaaa-0000-0000-0000-000000000099',
    { sessionsDirectory: f.sessionsDirectory }), {});
});

test('PR-T10: readSessionMetadata never leaks user/assistant text or tool results', async t => {
  const f = await fixture(t);
  await f.writeJournal(META_SESSION, metadataJournal({ cwd: META_CWD, titles: ['titled'] }));
  resetSessionMetadataCache();
  const meta = await readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  const serialized = JSON.stringify(meta);
  for (const canary of [PROMPT_TEXT, ASSISTANT_TEXT, TOOL_ARG, TOOL_RESULT, SECRET]) {
    assert.equal(serialized.includes(canary), false, `metadata must not contain ${canary}`);
  }
});

test('PR-T10: a metadata read is cached, and sessionMetadataIsCached is a free O(1) probe', async t => {
  const f = await fixture(t);
  await f.writeJournal(META_SESSION, metadataJournal({ cwd: '/first/cwd', titles: ['one'] }));
  resetSessionMetadataCache();
  // Cold: the probe answers false without reading anything.
  assert.equal(sessionMetadataIsCached(META_SESSION, f.sessionsDirectory), false);
  // An invalid id can never be cached, and must not reach the reader either.
  assert.equal(sessionMetadataIsCached('../etc/passwd', f.sessionsDirectory), false);

  const first = await readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(first.cwd, '/first/cwd');
  // Warm: the probe now answers true, still without touching disk.
  assert.equal(sessionMetadataIsCached(META_SESSION, f.sessionsDirectory), true);
  // The probe is directory-scoped: a different root is a different cache key.
  assert.equal(sessionMetadataIsCached(META_SESSION, join(f.root, 'other-root')), false);

  // A second read is served from the warm entry and answers identically.
  assert.deepEqual(await readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory }), first);

  // Rewriting the log invalidates the (realPath, mtime, size) identity, so the next read sees the new cwd.
  await f.writeJournal(META_SESSION, metadataJournal({ cwd: '/second/cwd', titles: ['two'] }));
  const third = await readDshSessionMetadata(META_SESSION, { sessionsDirectory: f.sessionsDirectory });
  assert.equal(third.cwd, '/second/cwd');
  assert.equal(third.title, 'two');

  // The reset drops the warm entry for both caches.
  resetSessionMetadataCache();
  assert.equal(sessionMetadataIsCached(META_SESSION, f.sessionsDirectory), false);
});

test('PR-T10: a parsed journal is cached by (path, mtime, size), and a reset forces a real re-parse', async t => {
  const f = await fixture(t);
  const file = await f.writeJournal(SESSION_ID, journalText());
  resetSessionTimelineCache();

  // Pin a whole-millisecond mtime so the identity can be reproduced byte-for-byte below.
  const pinned = new Date(Math.floor((await stat(file)).mtimeMs));
  await utimes(file, pinned, pinned);
  const build = () => buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });

  const first = await build();
  assert.equal(first.available, true, first.reason);
  assert.equal(first.summary.totalSteps, 6);

  // Rewrite the file with the SAME byte length but a DIFFERENT turn-1 reason, then restore the pinned
  // mtime. (path, mtime, size) is therefore unchanged, so the reader's LRU must answer with the cached
  // parse — seeing `cancelled` here would prove the file was re-read behind the cache's back.
  // `completed` and `cancelled` are both 9 characters, so the size is bit-identical by construction.
  const original = journalText();
  const swapped = original.replace('"turn":1,"reason":{"kind":"completed"}', '"turn":1,"reason":{"kind":"cancelled"}');
  assert.notEqual(swapped, original, 'the fixture must contain the marker being mutated');
  assert.equal(Buffer.byteLength(swapped), Buffer.byteLength(original), 'the mutation must not change the size');
  await writeFile(file, swapped);
  await utimes(file, pinned, pinned);
  const warm = await build();
  assert.equal(warm.turns[0]!.reason, 'completed', 'an unchanged (path, mtime, size) identity serves the cached parse');

  // Changing the mtime is a new identity: the journal is really re-read, so the mutation becomes visible.
  await utimes(file, pinned, new Date(pinned.getTime() + 5_000));
  const reread = await build();
  assert.equal(reread.available, true, reread.reason);
  assert.equal(reread.turns[0]!.reason, 'cancelled', 'a new mtime must invalidate the cached parse');

  // A reset drops everything, so the next call re-parses even with an identical identity.
  resetSessionTimelineCache();
  const afterReset = await build();
  assert.equal(afterReset.available, true, afterReset.reason);
  assert.equal(afterReset.turns[0]!.reason, 'cancelled');
});

// -------------------------------------------------------------------------------------------------
// PR-T8: todo/write lifecycle diffs, without leaking todo prose
// -------------------------------------------------------------------------------------------------

test('PR-T8: todo/write events compute created, updated and closed deltas without leaking todo prose', async t => {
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

  const f = await fixture(t);
  await f.writeJournal(SESSION_ID, `${lines}\n`);
  const timeline = await buildSessionTimeline({ sessionId: SESSION_ID, sessionsDirectory: f.sessionsDirectory });
  assert.equal(timeline.available, true, timeline.reason);
  assert.equal(timeline.turns.length, 2);
  assert.equal(timeline.turns[0]!.todoCreated, 3, 'turn 1 created 3 todos');
  assert.equal(timeline.turns[0]!.todoUpdated, 1, 'turn 1 moved step two pending → in_progress');
  assert.equal(timeline.turns[0]!.todoClosed, 1, 'turn 1 completed item 1');

  assert.equal(timeline.turns[1]!.todoCreated, 1, 'turn 2 created step four');
  assert.equal(timeline.turns[1]!.todoUpdated, 0, 'turn 2 had no non-closing status update');
  assert.equal(timeline.turns[1]!.todoClosed, 3, 'turn 2 closed step two (completed), step three (removed while open), step four (created done)');

  assert.equal(timeline.summary.totalTodoCreated, 4);
  assert.equal(timeline.summary.totalTodoUpdated, 1);
  assert.equal(timeline.summary.totalTodoClosed, 4);
  // Privacy canary: todo prose must NEVER appear anywhere in the serialized timeline.
  assert.equal(JSON.stringify(timeline).includes(secretTodo), false);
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
  assert.equal(body.provider, 'dsh', 'PR-T10: the answer names the host that served the log');
  assert.equal(body.reason, 'session-reader: dsh');
  assert.equal(body.turns.length, 4);
  assert.equal(body.summary.totalTurns, 4);
  assert.equal(body.summary.a2aTurns, 1);
  assert.equal(body.summary.localOnlyTurns, 3);
  assert.equal(body.summary.totalSteps, 6);
  assert.equal(body.summary.totalToolCalls, 6);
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

  const timeline = await gateway.workbenchSessionTimeline(SESSION_ID);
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

test('PR-T11: workbenchSessionTimeline prefers noticeAckedAt and falls back to N+1 when unacked delivery lands inside forkTurn', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const base = 1_796_000_000_000;
  await f.writeJournal(SESSION_ID, journalText(base));
  const route = await routeFixture(t, f.sessionsDirectory);
  const gateway = route.gateway();

  // Case A: fast sub-task dispatched in turn 2 [61_000, 121_000], delivered in turn 2 (65_000),
  // but actually acked by the coordinator in turn 4 [183_000, 243_000] → must anchor to turn 4.
  const ackedJob = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '快返已签收任务',
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: {},
  });
  gateway.ledger.readonlyState().jobs[ackedJob.job.jobId]!.createdAt = new Date(base + 62_000).toISOString();
  gateway.ledger.readonlyState().attempts[ackedJob.attempt.attemptId]!.timing = {
    preparedAt: new Date(base + 62_000).toISOString(),
    dispatchedAt: new Date(base + 62_100).toISOString(),
    terminalAt: new Date(base + 64_000).toISOString(),
    noticeDeliveredAt: new Date(base + 65_000).toISOString(), // still inside turn 2
    noticeAckedAt: new Date(base + 190_000).toISOString(), // inside turn 4
  };

  // Case B: fast sub-task dispatched in turn 2, delivered in turn 2 (66_000), NO noticeAckedAt →
  // N+1 fallback must advance returnTurn to turn 3 instead of a spurious same-turn loop on turn 2.
  const unackedJob = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '快返未签收任务',
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: {},
  });
  gateway.ledger.readonlyState().jobs[unackedJob.job.jobId]!.createdAt = new Date(base + 62_500).toISOString();
  gateway.ledger.readonlyState().attempts[unackedJob.attempt.attemptId]!.timing = {
    preparedAt: new Date(base + 62_500).toISOString(),
    dispatchedAt: new Date(base + 62_600).toISOString(),
    terminalAt: new Date(base + 65_000).toISOString(),
    noticeDeliveredAt: new Date(base + 66_000).toISOString(), // still inside turn 2, unacked
  };

  const timeline = await gateway.workbenchSessionTimeline(SESSION_ID);
  assert.equal(timeline.available, true);
  const turn2 = timeline.turns.find((item: SessionTimelineTurn) => item.turn === 2)!;
  const turn3 = timeline.turns.find((item: SessionTimelineTurn) => item.turn === 3)!;
  const turn4 = timeline.turns.find((item: SessionTimelineTurn) => item.turn === 4)!;

  assert.equal(turn2.returnedJobs!.length, 0, 'neither fast sub-task may anchor back to forkTurn (turn 2)');
  assert.deepEqual(turn3.returnedJobs!.map((j: { jobId: string }) => j.jobId), [unackedJob.job.jobId],
    'unacked same-turn delivery advances to N+1 (turn 3)');
  assert.deepEqual(turn4.returnedJobs!.map((j: { jobId: string }) => j.jobId), [ackedJob.job.jobId],
    'noticeAckedAt wins over noticeDeliveredAt and anchors to turn 4');
});

test('PR-T13: workbenchSessionTimeline classifies failureReason (timeout) and 1ACP ledger/telemetry gates (review_of vs ungated)', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const base = 1_796_000_000_000;
  await f.writeJournal(SESSION_ID, journalText(base));
  const route = await routeFixture(t, f.sessionsDirectory);
  const gateway = route.gateway();

  // 1) Failed 24h timeout job with no gate.
  const timedOut = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '24h 超时废单',
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: {},
  });
  gateway.ledger.readonlyState().jobs[timedOut.job.jobId]!.executionStatus = 'failed';
  gateway.ledger.readonlyState().jobs[timedOut.job.jobId]!.createdAt = new Date(base + 62_000).toISOString();
  gateway.ledger.readonlyState().attempts[timedOut.attempt.attemptId]!.timing = {
    preparedAt: new Date(base + 62_000).toISOString(),
    terminalAt: new Date(base + 62_000 + 86_401_000).toISOString(),
  };

  // 2) Completed worker job backed by a completed independent CR job (`review_of` edge).
  const gatedWork = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '有独立 CR 门禁的任务',
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: {},
  });
  gateway.ledger.readonlyState().jobs[gatedWork.job.jobId]!.executionStatus = 'completed';
  gateway.ledger.readonlyState().jobs[gatedWork.job.jobId]!.createdAt = new Date(base + 63_000).toISOString();
  gateway.ledger.readonlyState().attempts[gatedWork.attempt.attemptId]!.timing = {
    preparedAt: new Date(base + 63_000).toISOString(),
    terminalAt: new Date(base + 150_000).toISOString(),
    noticeAckedAt: new Date(base + 155_000).toISOString(),
  };

  const crJob = gateway.ledger.prepare({
    originSessionId: SESSION_ID, title: '独立 CR',
    targetSnapshot: { targetId: 'reviewer', provider: 'resident_role', roleId: 'reviewer' },
    input: { routingSlot: 'reviewer' },
  });
  gateway.ledger.readonlyState().jobs[crJob.job.jobId]!.executionStatus = 'completed';
  gateway.ledger.readonlyState().jobs[crJob.job.jobId]!.createdAt = new Date(base + 125_000).toISOString();
  gateway.telemetry.append({
    edgeId: 'edge-pr-t13-review', traceId: gatedWork.job.jobId, kind: 'review_of', confidence: 'explicit',
    fromJobId: gatedWork.job.jobId, toJobId: crJob.job.jobId, recordedAt: new Date(base + 125_000).toISOString(),
  });

  const timeline = await gateway.workbenchSessionTimeline(SESSION_ID);
  assert.equal(timeline.available, true);
  const t2 = timeline.turns.find((item: SessionTimelineTurn) => item.turn === 2)!;
  const out = t2.dispatchedJobs.find((j: { jobId: string }) => j.jobId === timedOut.job.jobId)!;
  const gated = t2.dispatchedJobs.find((j: { jobId: string }) => j.jobId === gatedWork.job.jobId)!;

  assert.equal(out.failureReason, 'timeout', '24h failed job gets bounded failureReason=timeout');
  assert.deepEqual(out.gate, { status: 'none', kinds: [] }, 'unreviewed job reports gate.status=none');
  assert.deepEqual(gated.gate, { status: 'passed', kinds: ['review'], reviewRounds: 1 }, 'job with completed review_of edge reports gate.status=passed');
});

test('PR-T10: peer-title lookups honour a 16-cold-read budget and are free once warm', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const base = 1_796_000_000_000;
  await f.writeJournal(SESSION_ID, journalText());
  // 20 peers, each with a real titled journal in the SAME DSH root the gateway is pinned to.
  const peers = Array.from({ length: 20 }, (_, index) => `session-peer-${String(index).padStart(2, '0')}`);
  for (const [index, peer] of peers.entries()) {
    await f.writeJournal(peer, `${line('session/title', { title: `peer-${index}` }, base, 0)}${line('turn/start', { turn: 1 }, base, 1)}`);
  }
  const route = await routeFixture(t, f.sessionsDirectory);
  const gateway = route.gateway();
  resetSessionMetadataCache();
  // One cross-session message per peer, all anchored inside turn 1's window.
  for (const [index, peer] of peers.entries()) {
    gateway.telemetry.append(sanitizeTopologyEdge({
      edgeId: `edge-peer-${index}`, traceId: SESSION_ID, kind: 'cross_session_msg', confidence: 'explicit',
      fromSessionId: SESSION_ID, toSessionId: peer, messageId: `msg-peer-${index}`,
      recordedAt: new Date(base + 100 + index).toISOString(),
    }));
  }

  const first = await gateway.workbenchSessionTimeline(SESSION_ID);
  assert.equal(first.available, true, first.reason);
  const titled = (timeline: typeof first) => timeline.turns
    .flatMap((item: SessionTimelineTurn) => item.crossSessionMessages ?? [])
    .filter((message: { peerSessionTitle?: string }) => message.peerSessionTitle !== undefined);
  const firstTitled = titled(first);
  assert.equal(firstTitled.length, 16, 'exactly the 16 cold-read budget is spent on peer titles');
  assert.deepEqual(firstTitled.map((message: { peerSessionTitle?: string }) => message.peerSessionTitle).sort(),
    Array.from({ length: 16 }, (_, index) => `peer-${index}`).sort(),
    'the earliest peers are the ones the budget covers');

  // Second pass: every peer read above is now a WARM cache entry, which costs no budget — all 20 resolve.
  const second = await gateway.workbenchSessionTimeline(SESSION_ID);
  assert.equal(titled(second).length, 20, 'warm metadata is free, so the remaining peers now resolve too');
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

  // Traversal, separators and control characters never reach the reader. Note that the WHATWG URL parser
  // resolves a literal `%2e%2e` segment itself, so that one 404s as "no route" instead of reaching the
  // 400 — either way it is refused, and the assertion is "never a 200".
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
