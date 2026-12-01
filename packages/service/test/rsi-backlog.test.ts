/**
 * The evolution backlog and the proposal hook that fills it.
 *
 * These cases are written to fail on a broken implementation, not to describe the happy path:
 * a dropped line, a duplicated sourceRef, a guessed project root or a backlog row leaking into the
 * knowledge index all have to turn red here.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { openTicket, type TicketProposal } from '../src/execution/ticket.js';
import { backlogEntrySchema, backlogPath, addBacklogEntry, enqueueAcceptedProposal, formatBacklogText, listBacklogEntries, loadBacklog, nextBacklogId, saveBacklogAtomic, updateBacklogStatus, type BacklogEntry } from '../src/rsi/backlog.js';
import { compileKnowledgeIndex } from '../src/rsi/compile.js';

const exec = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '../../..');
const cli = join(repoRoot, 'packages/service/bin/acp-service.ts');
const sha = 'a9b8364f9f96acc179f73b64c3bb498f925b914d';

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const result = await exec(process.execPath, ['--import', 'tsx', cli, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

async function tempRepo(t: TestContext, prefix = 'rsi-backlog-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'BL-001', title: '一条待排期的改造', kind: 'feature', layer: 'A5', priority: 'P2', status: 'open',
  source: 'session-test', createdAt: '2026-11-29T00:00:00Z', acceptance: '合入后能验收',
  ...over,
});
const entryOf = (over: Record<string, unknown> = {}): BacklogEntry => backlogEntrySchema.parse(row(over));

test('the repository backlog parses, and no backlog row is ever indexed as a knowledge constraint', async () => {
  const entries = await loadBacklog(repoRoot);
  assert.ok(entries.length >= 6, `the repository backlog keeps its rows (got ${entries.length})`);
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length, 'backlog ids are unique');
  for (const entry of entries) assert.equal(backlogEntrySchema.safeParse(entry).success, true);

  const bl004 = entries.find(entry => entry.id === 'BL-004');
  assert.equal(bl004?.status, 'done', 'BL-004 is closed after PR #42 merged');
  assert.equal(bl004?.linkedPr, 42);
  assert.equal(bl004?.mergeCommit, sha);
  assert.match(bl004?.note ?? '', /46171480941/, 'the note carries the CI run that was green');
  assert.match(bl004?.note ?? '', /3d04522e/, 'and the cross-model review round');

  const bl005 = entries.find(entry => entry.id === 'BL-005');
  assert.equal(bl005?.status, 'done', 'BL-005 is closed after PR #43 merged');
  assert.equal(bl005?.linkedPr, 43);
  assert.equal(bl005?.mergeCommit, '12102e6862153dca585a6a1cf3ac4a79342425dd');
  assert.match(bl005?.note ?? '', /46206699956/, 'the note carries the Round 2 CI run that was green');
  assert.match(bl005?.note ?? '', /4173e408/, 'and the Round 2 cross-model review');

  const bl006 = entries.find(entry => entry.id === 'BL-006');
  assert.equal(bl006?.status, 'done', 'BL-006 is closed after PR #44 merged');
  assert.equal(bl006?.linkedPr, 44);
  assert.equal(bl006?.mergeCommit, '26cd7753638423f202da81a0244ff16da794ca9f');
  assert.match(bl006?.note ?? '', /46210460206/, 'the note carries the Round 2 CI run that was green');
  assert.match(bl006?.note ?? '', /119d51b4/, 'and the Round 2 cross-model review');
  assert.equal(bl006?.priority, 'P1');
  assert.equal(bl006?.kind, 'harden_check');
  assert.equal(bl006?.layer, 'A1/A3');
  assert.match(String(bl006?.acceptance), /lifecycleMode/);

  const bl007 = entries.find(entry => entry.id === 'BL-007');
  assert.equal(bl007?.status, 'open');
  assert.equal(bl007?.kind, 'proposal');
  assert.equal(bl007?.priority, 'P2');
  assert.match(bl007?.note ?? '', /docs\/proposals\/exemplar-capture-distill-reproduce-20261129\.md/);

  // The knowledge layer must never recall a scheduled change as an active rule.
  const index = await compileKnowledgeIndex(repoRoot);
  assert.ok(index.entries.length >= 3, 'the solution cards are still indexed');
  assert.deepEqual(index.entries.filter(entry => entry.filePath.includes('backlog.jsonl')), [],
    'compileKnowledgeIndex must not index backlog.jsonl');
  assert.deepEqual(index.entries.filter(entry => entry.id.startsWith('BL-')), [], 'no backlog id may reach learnings_lookup');
});

test('add, list, done: one row at a time, a repeated sourceRef is returned instead of written twice', async t => {
  const dir = await tempRepo(t);
  assert.deepEqual(await loadBacklog(dir), [], 'a repository without the file has an empty backlog');

  const first = await addBacklogEntry({ repoRoot: dir, title: '第一条', source: 'session-a', acceptance: '可验收',
    now: () => new Date('2026-11-29T00:00:00.000Z') });
  assert.equal(first.created, true);
  assert.equal(first.entry.id, 'BL-001');
  assert.equal(first.entry.status, 'open');
  assert.equal(first.entry.kind, 'feature');
  assert.equal(first.entry.layer, 'A5');
  assert.equal(first.entry.priority, 'P2');
  assert.equal(first.entry.createdAt, '2026-11-29T00:00:00.000Z', 'createdAt is the real UTC instant the caller gave');
  assert.equal(first.path, join(dir, 'docs', 'solutions', 'backlog.jsonl'));
  assert.equal(first.path, backlogPath(dir));

  const second = await addBacklogEntry({ repoRoot: dir, title: '第二条', source: 'session-b', acceptance: '可验收',
    kind: 'harden_check', priority: 'P0', layer: 'A1/A3', roleId: 'pr-delivery', sourceRef: 'ticket:job-1:R1-1',
    now: () => new Date('2026-11-29T00:01:00.000Z') });
  assert.equal(second.created, true);
  assert.equal(second.entry.id, 'BL-002');

  const replay = await addBacklogEntry({ repoRoot: dir, title: '换了标题也不该新增', source: 'session-c', acceptance: '可验收',
    sourceRef: 'ticket:job-1:R1-1' });
  assert.equal(replay.created, false);
  assert.deepEqual(replay.entry, second.entry, 'the stored row comes back unchanged');
  assert.equal((await loadBacklog(dir)).length, 2, 'a replayed sourceRef adds no row');

  const third = await addBacklogEntry({ repoRoot: dir, title: '第三条', source: 'session-d', acceptance: '可验收',
    now: () => new Date('2026-11-29T00:02:00.000Z') });
  assert.equal(third.entry.id, 'BL-003', 'ids continue past the rows already stored');
  assert.equal(nextBacklogId([]), 'BL-001');
  assert.equal(nextBacklogId([entryOf({ id: 'BL-009' })]), 'BL-010', 'three digits are zero-padded');
  assert.equal(nextBacklogId([entryOf({ id: 'BL-1234' })]), 'BL-1235');

  assert.deepEqual((await listBacklogEntries({ repoRoot: dir, status: 'open', roleId: 'pr-delivery' })).map(entry => entry.id), ['BL-002']);
  assert.deepEqual((await listBacklogEntries({ repoRoot: dir, priority: 'P0' })).map(entry => entry.id), ['BL-002']);
  assert.deepEqual((await listBacklogEntries({ repoRoot: dir, kind: 'feature' })).map(entry => entry.id), ['BL-001', 'BL-003']);
  assert.deepEqual(await listBacklogEntries({ repoRoot: dir, status: 'done' }), []);
  assert.equal((await listBacklogEntries({ repoRoot: dir })).length, 3, 'no filter lists everything');
  await assert.rejects(listBacklogEntries({ repoRoot: dir, status: 'finished' }), /status must be one of open\|in_progress\|done\|dropped/);
  await assert.rejects(listBacklogEntries({ repoRoot: dir, priority: 'P9' }), /priority must be one of/);
  await assert.rejects(listBacklogEntries({ repoRoot: dir, kind: 'wish' }), /kind must be one of/);

  const done = await updateBacklogStatus({ repoRoot: dir, id: 'BL-001', status: 'done', linkedPr: 99, mergeCommit: sha, note: '合入',
    now: () => new Date('2026-11-29T01:00:00.000Z') });
  assert.equal(done.entry.status, 'done');
  assert.equal(done.entry.linkedPr, 99);
  assert.equal(done.entry.mergeCommit, sha);
  assert.equal(done.entry.note, '合入');
  assert.equal(done.entry.updatedAt, '2026-11-29T01:00:00.000Z', 'updatedAt is a real UTC instant');
  assert.equal((await loadBacklog(dir))[0]?.status, 'done', 'the change reached the file');
  assert.equal((await loadBacklog(dir))[1]?.status, 'open', 'and no other row moved');

  await assert.rejects(updateBacklogStatus({ repoRoot: dir, id: 'BL-404', status: 'done' }), /no backlog entry BL-404/);
  await assert.rejects(updateBacklogStatus({ repoRoot: dir, id: 'BL-001', status: 'finished' }), /status must be one of/);
  await assert.rejects(updateBacklogStatus({ repoRoot: dir, id: 'BL-001', status: 'done', linkedPr: 0 }), /linkedPr must be a positive integer/);
  await assert.rejects(updateBacklogStatus({ repoRoot: dir, id: 'BL-001', status: 'done', mergeCommit: 'not-a-commit' }), /mergeCommit/);
  await assert.rejects(updateBacklogStatus({ repoRoot: dir, id: 'bl-001', status: 'done' }), /backlog id must look like BL-007/);

  const raw = await readFile(backlogPath(dir), 'utf8');
  assert.ok(raw.endsWith('\n'), 'the file ends with a newline');
  assert.equal(raw.trimEnd().split('\n').length, 3, 'one JSON object per line');
  for (const line of raw.trimEnd().split('\n')) assert.deepEqual(backlogEntrySchema.safeParse(JSON.parse(line)).success, true);
  assert.deepEqual((await readdir(join(dir, 'docs', 'solutions'))).filter(name => name.includes('.tmp')), [],
    'the atomic write leaves no temporary file behind');

  const text = formatBacklogText(await loadBacklog(dir));
  assert.match(text, /\[BL-001\] done/);
  assert.match(text, /role pr-delivery/, 'the role is shown when a row carries one');
  assert.match(formatBacklogText([]), /没有符合条件的条目/);
});

test('a broken line names its line number and a refused write leaves the file untouched', async t => {
  const dir = await tempRepo(t);
  await mkdir(join(dir, 'docs', 'solutions'), { recursive: true });
  const file = backlogPath(dir);

  await writeFile(file, `${JSON.stringify(row())}\n${JSON.stringify(row({ id: 'BL-002', acceptance: undefined }))}\n`);
  await assert.rejects(loadBacklog(dir), /docs\/solutions\/backlog\.jsonl:2: acceptance: /,
    'a row missing a required field names its own line, and is never skipped');

  await writeFile(file, `${JSON.stringify(row())}\nnot json\n`);
  await assert.rejects(loadBacklog(dir), /docs\/solutions\/backlog\.jsonl:2: not valid JSON/);

  await writeFile(file, `${JSON.stringify(row({ id: 'BL-7' }))}\n`);
  await assert.rejects(loadBacklog(dir), /backlog\.jsonl:1: id: id must look like BL-007/);

  await writeFile(file, `${JSON.stringify(row({ createdAt: '2026-11-29 00:00:00' }))}\n`);
  await assert.rejects(loadBacklog(dir), /createdAt: must be an ISO-8601 instant/);

  await writeFile(file, `${JSON.stringify(row({ secret: 'nobody knows this field' }))}\n`);
  await assert.rejects(loadBacklog(dir), /unrecognized key|Unrecognized key/i, 'an unknown field is a mistake, not something to keep');

  const before = `${JSON.stringify(row())}\n`;
  await writeFile(file, before);
  await assert.rejects(saveBacklogAtomic(dir, [{ ...entryOf(), status: 'finished' } as unknown as BacklogEntry]), /invalid backlog entry/);
  assert.equal(await readFile(file, 'utf8'), before, 'a refused write leaves the previous complete file in place');

  assert.deepEqual(await loadBacklog(join(dir, 'nowhere')), [], 'a missing directory is an empty backlog, not an error');
});

test('rewriting an unchanged backlog keeps its bytes, so the ledger diff only shows the real change', async t => {
  const dir = await tempRepo(t);
  const original = await readFile(join(repoRoot, 'docs', 'solutions', 'backlog.jsonl'), 'utf8');
  await mkdir(join(dir, 'docs', 'solutions'), { recursive: true });
  await writeFile(backlogPath(dir), original);
  const entries = await loadBacklog(dir);
  await saveBacklogAtomic(dir, entries);
  assert.equal(await readFile(backlogPath(dir), 'utf8'), original, 'the schema keeps the field order of the existing file');
});

test('acp-service rsi backlog add|list|done works end to end and refuses a missing argument', async t => {
  const dir = await tempRepo(t, 'rsi-backlog-cli-');

  const added = JSON.parse((await runCli(['rsi', 'backlog', 'add', '--repo', dir, '--title', '给伴生会话的事件队列',
    '--source', 'session-test', '--acceptance', '接受后能按事件消费', '--kind', 'harden_check', '--priority', 'P1',
    '--role-id', 'pr-delivery', '--source-ref', 'ticket:job-9:R1-1', '--note', '本轮', '--json'])).stdout) as
    { created: boolean; entry: { id: string; kind: string; priority: string; status: string; roleId?: string }; path: string };
  assert.equal(added.created, true);
  assert.equal(added.entry.id, 'BL-001');
  assert.equal(added.entry.kind, 'harden_check');
  assert.equal(added.entry.priority, 'P1');
  assert.equal(added.entry.roleId, 'pr-delivery');
  assert.equal(added.entry.status, 'open');

  const replayed = JSON.parse((await runCli(['rsi', 'backlog', 'add', '--repo', dir, '--title', '另一条',
    '--source', 'session-test', '--acceptance', '不该新增', '--source-ref', 'ticket:job-9:R1-1', '--json'])).stdout) as { created: boolean; entry: { id: string } };
  assert.equal(replayed.created, false, 'the CLI respects the idempotency key too');
  assert.equal(replayed.entry.id, 'BL-001');

  const listed = JSON.parse((await runCli(['rsi', 'backlog', 'list', '--repo', dir, '--status', 'open',
    '--role-id', 'pr-delivery', '--json'])).stdout) as { id: string }[];
  assert.deepEqual(listed.map(entry => entry.id), ['BL-001']);
  assert.deepEqual(JSON.parse((await runCli(['rsi', 'backlog', 'list', '--repo', dir, '--priority', 'P0', '--json'])).stdout), []);

  const done = JSON.parse((await runCli(['rsi', 'backlog', 'done', '--repo', dir, '--id', 'BL-001', '--pr', '99',
    '--commit', sha, '--note', '三绿合入', '--json'])).stdout) as { entry: { status: string; linkedPr?: number; mergeCommit?: string } };
  assert.equal(done.entry.status, 'done');
  assert.equal(done.entry.linkedPr, 99);
  assert.equal(done.entry.mergeCommit, sha);
  assert.equal((await loadBacklog(dir))[0]?.note, '三绿合入');

  const human = await runCli(['rsi', 'backlog', 'list', '--repo', dir]);
  assert.match(human.stdout, /演进清单（1 条/);
  assert.match(human.stdout, /\[BL-001\] done/);

  await assert.rejects(runCli(['rsi', 'backlog', 'add', '--repo', dir, '--source', 's', '--acceptance', 'a']),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.notEqual(error.code, 0, 'a missing --title must not exit 0');
      assert.match(String(error.stderr), /--title is required/);
      return true;
    });
  await assert.rejects(runCli(['rsi', 'backlog', 'done', '--repo', dir]),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.notEqual(error.code, 0);
      assert.match(String(error.stderr), /--id is required/);
      return true;
    });
  await assert.rejects(runCli(['rsi', 'backlog', 'done', '--repo', dir, '--id', 'BL-404']),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.notEqual(error.code, 0);
      assert.match(String(error.stderr), /no backlog entry BL-404/);
      return true;
    });
  await assert.rejects(runCli(['rsi', 'backlog', 'watch', '--repo', dir]),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.notEqual(error.code, 0);
      assert.match(String(error.stderr), /Unknown rsi backlog command: watch/);
      return true;
    });
});

const token = 'backlog-workbench-test-credential';
const relaySecret = 'page-relay-secret-for-backlog-tests-000001';

interface GatewayFixture {
  root: string; project: string; gateway: Awaited<ReturnType<typeof serveA2AGateway>>['gateway'];
  backlogFile: string;
  seed(proposals: TicketProposal[]): { originSessionId: string; jobId: string };
}

async function gatewayFixture(t: TestContext, options: { projectRoot?: boolean } = {}): Promise<GatewayFixture> {
  const root = await mkdtemp(join(tmpdir(), 'rsi-backlog-gateway-'));
  const project = join(root, 'project');
  const host = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { token, reviewerId: 'local-owner', pageRelaySecret: relaySecret,
      ...(options.projectRoot === false ? {} : { projectRoot: project }) } }, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const gateway = host.gateway;
  return {
    root, project, gateway, backlogFile: join(project, 'docs', 'solutions', 'backlog.jsonl'),
    seed(proposals) {
      const prepared = gateway.ledger.prepare({ originSessionId: 'owner', title: '提议任务', caseId: 'case-1',
        targetSnapshot: { targetId: 'executor', provider: 'a2a' }, input: { prompt: '交稿' } });
      gateway.ledger.changeTicket(prepared.job.originSessionId, prepared.job.jobId, () => {
        const opened = openTicket('demo-role', 'case-1');
        opened.ticket.proposals.push(...proposals);
        return opened;
      });
      return { originSessionId: prepared.job.originSessionId, jobId: prepared.job.jobId };
    },
  };
}

const proposal = (over: Partial<TicketProposal> & Pick<TicketProposal, 'id' | 'kind' | 'text'>): TicketProposal =>
  ({ raisedInRound: 1, state: 'open', ...over });

test('an accepted proposal on ticket_proposal becomes one open backlog row, and a replay adds nothing', async t => {
  const f = await gatewayFixture(t);
  const job = f.seed([
    proposal({ id: 'R1-1', kind: 'check', text: '加一条检查\n覆盖空载荷' }),
    proposal({ id: 'R1-2', kind: 'eval_change', text: '加一个负样本', evidence: 'CI run 46171480941 上没有拦住' }),
    proposal({ id: 'R1-3', kind: 'role', text: '开头先写场景' }),
    proposal({ id: 'R1-4', kind: 'qa', text: 'QA 换一个视角' }),
  ]);

  await f.gateway.invoke('ticket_proposal', { originSessionId: job.originSessionId, jobId: job.jobId,
    proposalId: 'R1-1', state: 'accepted', by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' } });
  const afterAccept = await loadBacklog(f.project);
  assert.equal(afterAccept.length, 1, 'an accepted proposal is scheduled work');
  const [check] = afterAccept;
  assert.equal(check?.kind, 'harden_check');
  assert.equal(check?.priority, 'P1');
  assert.equal(check?.status, 'open');
  assert.equal(check?.layer, 'A5/role');
  assert.equal(check?.roleId, 'demo-role', 'the ticket role is carried over');
  assert.equal(check?.sourceRef, `ticket:${job.jobId}:R1-1`);
  assert.equal(check?.source, `ticket_proposal(check) job=${job.jobId} proposal=R1-1`);
  assert.equal(check?.title, '加一条检查 覆盖空载荷', 'the title is one clean line');
  assert.match(check?.acceptance ?? '', /提案正文：加一条检查/);

  await f.gateway.invoke('ticket_proposal', { originSessionId: job.originSessionId, jobId: job.jobId,
    proposalId: 'R1-1', state: 'accepted', by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' } });
  assert.equal((await loadBacklog(f.project)).length, 1, 'settling the same proposal twice writes no second row');

  for (const [proposalId, state] of [['R1-3', 'rejected'], ['R1-4', 'done']] as const) {
    await f.gateway.invoke('ticket_proposal', { originSessionId: job.originSessionId, jobId: job.jobId, proposalId, state,
      by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' } });
  }
  assert.equal((await loadBacklog(f.project)).length, 1, 'only an accepted proposal is scheduled');

  // The page route is a person too, and a governance proposal carries its evidence into the row.
  await f.gateway.decideWorkbenchProposal(job.jobId, 'R1-2', { state: 'accepted', note: '本轮就补' }, 'page');
  const rows = await loadBacklog(f.project);
  assert.equal(rows.length, 2);
  const governance = rows.find(entry => entry.kind === 'governance');
  assert.equal(governance?.priority, 'P0');
  assert.equal(governance?.sourceRef, `ticket:${job.jobId}:R1-2`);
  assert.equal(governance?.acceptance.includes('证据：CI run 46171480941 上没有拦住'), true, 'the evidence travels with the row');
  assert.equal(governance?.acceptance.includes('裁决说明：本轮就补'), true, 'so does the decision note');

  await f.gateway.decideWorkbenchProposal(job.jobId, 'R1-2', { state: 'accepted' }, 'page');
  assert.equal((await loadBacklog(f.project)).length, 2, 'the page route is idempotent as well');

  const ticket = f.gateway.ledger.ticket(job.originSessionId, job.jobId);
  assert.deepEqual(ticket.proposals.map(item => [item.id, item.state]),
    [['R1-1', 'accepted'], ['R1-2', 'accepted'], ['R1-3', 'rejected'], ['R1-4', 'done']], 'the ticket still says what the person decided');
});

test('without a configured project root the decision still works and no backlog is written anywhere', async t => {
  const f = await gatewayFixture(t, { projectRoot: false });
  const job = f.seed([proposal({ id: 'R1-1', kind: 'check', text: '加一条检查' })]);
  // Every place a guess could land: the process cwd, the state root, the (unconfigured) project root, and the real ledger.
  const candidates = [join(process.cwd(), 'docs', 'solutions', 'backlog.jsonl'), join(f.root, 'docs', 'solutions', 'backlog.jsonl'),
    f.backlogFile, join(repoRoot, 'docs', 'solutions', 'backlog.jsonl')];
  const snapshot = new Map<string, string | undefined>();
  for (const file of candidates) snapshot.set(file, await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    assert.equal(error.code, 'ENOENT', `unreadable candidate ${file}: ${error.code}`);
    return undefined;
  }));

  const ticket = await f.gateway.invoke('ticket_proposal', { originSessionId: job.originSessionId, jobId: job.jobId,
    proposalId: 'R1-1', state: 'accepted', by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' } }) as { proposals: { id: string; state: string }[] };
  assert.equal(ticket.proposals[0]?.state, 'accepted', 'the settlement keeps its existing result shape');

  for (const file of candidates) {
    const after = await readFile(file, 'utf8').catch(() => undefined);
    assert.equal(after, snapshot.get(file), `an unconfigured project root must never write ${file.split(sep).slice(-4).join('/')}`);
  }
  assert.equal((await readdir(f.root)).filter(name => name === 'docs').length, 0, 'nothing was created under the state root');
});

test('concurrent backlog writes never drop rows and keep sourceRef idempotent', async t => {
  const dir = await tempRepo(t, 'rsi-backlog-concurrency-');
  const [first, second] = await Promise.all([
    addBacklogEntry({ repoRoot: dir, title: 'first', source: 's1', acceptance: 'a1', sourceRef: 'ref:1' }),
    addBacklogEntry({ repoRoot: dir, title: 'second', source: 's2', acceptance: 'a2', sourceRef: 'ref:2' }),
  ]);
  assert.deepEqual([first.entry.id, second.entry.id].sort(), ['BL-001', 'BL-002']);
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  const afterDistinct = await loadBacklog(dir);
  assert.equal(afterDistinct.length, 2, 'concurrent distinct adds must persist both rows');

  const [sameA, sameB] = await Promise.all([
    addBacklogEntry({ repoRoot: dir, title: 'winner', source: 's3', acceptance: 'a3', sourceRef: 'ref:same' }),
    addBacklogEntry({ repoRoot: dir, title: 'loser', source: 's3', acceptance: 'a3', sourceRef: 'ref:same' }),
  ]);
  assert.equal(sameA.entry.id, sameB.entry.id);
  assert.deepEqual([sameA.created, sameB.created].sort(), [false, true], 'only one concurrent caller creates the row');
  const afterSame = await loadBacklog(dir);
  assert.equal(afterSame.length, 3, 'concurrent duplicate sourceRef must write only one row');
  assert.equal(afterSame[2]?.title, 'winner');
});

test('non-directory ticket roleId and a hand-corrupted backlog file never break proposal settlement', async t => {
  const f = await gatewayFixture(t);
  const prepared = f.gateway.ledger.prepare({ originSessionId: 'owner', title: '非目录角色名任务', caseId: 'case-bad-role',
    targetSnapshot: { targetId: 'executor', provider: 'a2a' }, input: { prompt: '交稿' } });
  f.gateway.ledger.changeTicket(prepared.job.originSessionId, prepared.job.jobId, () => {
    const opened = openTicket('bad role/名', 'case-bad-role');
    opened.ticket.proposals.push(
      proposal({ id: 'R1-1', kind: 'check', text: '非目录角色名也应能正常结算并入列' }),
      proposal({ id: 'R1-2', kind: 'role', text: '坏台账下仍应完成提案结算' }),
    );
    return opened;
  });

  // 1. Non-directory roleId settles cleanly and omits roleId on the backlog row instead of throwing.
  const settled = await f.gateway.invoke('ticket_proposal', {
    originSessionId: prepared.job.originSessionId, jobId: prepared.job.jobId,
    proposalId: 'R1-1', state: 'accepted', by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' },
  }) as { proposals: TicketProposal[] };
  assert.equal(settled.proposals.find(p => p.id === 'R1-1')?.state, 'accepted');
  const rows = await loadBacklog(f.project);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.roleId, undefined, 'unsafe ticket roleId is omitted instead of failing settlement');

  // 2. A corrupt backlog.jsonl warns instead of turning a committed ledger decision into an RPC error.
  await writeFile(f.backlogFile, '{ not json }\n', 'utf8');
  const settledCorrupt = await f.gateway.decideWorkbenchProposal(prepared.job.jobId, 'R1-2', { state: 'accepted' }, 'page');
  assert.equal(settledCorrupt.ticket.proposals.find(p => p.id === 'R1-2')?.state, 'accepted');
});

test('nextBacklogId handles huge numbers via BigInt and composeAcceptance preserves evidence and note', async t => {
  const dir = await tempRepo(t, 'rsi-backlog-edges-');
  const hugeId = nextBacklogId([{
    id: 'BL-99999999999999999999999', title: 'x', kind: 'feature', layer: 'A5', priority: 'P2',
    status: 'open', source: 's', createdAt: '2026-11-29T00:00:00Z', acceptance: 'a',
  }]);
  assert.equal(hugeId, 'BL-100000000000000000000000');
  assert.doesNotMatch(hugeId, /e\+/i);

  const written = await enqueueAcceptedProposal({
    repoRoot: dir,
    jobId: 'job-long',
    roleId: 'pr-delivery',
    proposal: {
      id: 'R1-9',
      kind: 'eval_change',
      text: '长提案正文'.repeat(500),
      evidence: '关键回归证据-KEEP',
      note: '人工裁决说明-KEEP',
    },
  });
  assert.ok(written.entry.acceptance.length <= 2000);
  assert.match(written.entry.acceptance, /证据：关键回归证据-KEEP/);
  assert.match(written.entry.acceptance, /裁决说明：人工裁决说明-KEEP/);
});

test('a stale backlog lock that cannot be removed times out in bounded time instead of spinning', { timeout: 20_000 }, async t => {
  const dir = await tempRepo(t, 'rsi-backlog-stale-lock-');
  const lock = join(dir, 'docs', 'solutions', '.backlog.jsonl.lock');
  // A *directory* wearing the lock name: `open(O_CREAT|O_EXCL)` still reports EEXIST, but `unlink` can
  // never remove it (EPERM on macOS, EISDIR on Linux). The old retry loop treated that as "stale, retry"
  // and re-attempted the same failing unlink forever, burning 100% of a core.
  await mkdir(lock, { recursive: true });
  const stale = new Date(Date.now() - 10 * 60_000);
  await utimes(lock, stale, stale);

  const started = Date.now();
  await assert.rejects(
    addBacklogEntry({ repoRoot: dir, title: '写不进去', source: 'session-stale', acceptance: '可验收',
      lock: { timeoutMs: 250, staleMs: 1_000 } }),
    /timed out waiting for backlog lock/,
    'an unremovable stale lock must be reported as a timeout, not waited on forever',
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 200, `the caller waited out its deadline (${elapsed}ms)`);
  assert.ok(elapsed < 10_000, `and gave up in bounded time instead of spinning (${elapsed}ms)`);

  // The refusal is clean: nothing was written, and the stale lock it could not remove is untouched.
  assert.deepEqual(await loadBacklog(dir), []);
  assert.equal((await stat(lock)).isDirectory(), true);
  assert.equal((await readdir(join(dir, 'docs', 'solutions'))).filter(name => name.includes('.tmp')).length, 0);
});

test('two CLI processes adding at the same time both succeed with distinct ids (cross-process O_EXCL lock)', { timeout: 120_000 }, async t => {
  const dir = await tempRepo(t, 'rsi-backlog-cross-process-');
  // Two real OS processes, not two promises: only a real file lock can serialize their read-modify-write.
  const [first, second] = await Promise.all([
    runCli(['rsi', 'backlog', 'add', '--repo', dir, '--title', '进程甲写入', '--source', 'cli-a', '--acceptance', '甲可验收', '--json']),
    runCli(['rsi', 'backlog', 'add', '--repo', dir, '--title', '进程乙写入', '--source', 'cli-b', '--acceptance', '乙可验收', '--json']),
  ]);
  const a = JSON.parse(first.stdout) as { created: boolean; entry: { id: string; title: string } };
  const b = JSON.parse(second.stdout) as { created: boolean; entry: { id: string; title: string } };
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.deepEqual([a.entry.id, b.entry.id].sort(), ['BL-001', 'BL-002'], 'neither process read a file the other was still writing');

  const entries = await loadBacklog(dir);
  assert.equal(entries.length, 2, 'both rows survived: the second writer read the first writer\'s row');
  assert.deepEqual(entries.map(entry => entry.title).sort(), ['进程甲写入', '进程乙写入'].sort());
  const raw = await readFile(backlogPath(dir), 'utf8');
  assert.equal(raw.trimEnd().split('\n').length, 2, 'exactly two JSON lines reach the file');
  assert.equal((await readdir(join(dir, 'docs', 'solutions'))).filter(name => name !== 'backlog.jsonl').length, 0,
    'the lock file is released and no temporary file is left behind');
});
