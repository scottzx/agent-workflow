import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { calibrateRole } from '../src/rsi/calibrate.js';
import { checkGate } from '../src/rsi/gate.js';
import { JobLedger } from '../src/execution/ledger.js';
import { invokeTicket, pendingItems, type Ticket } from '../src/execution/ticket.js';
import { type LedgerEntry, runOutlineCase, type OutlineRunOptions } from '../src/rsi/outline-run.js';

const ROLE = resolve(import.meta.dirname, '../../../.1agents/roles/product-intro-outline');
/**
 * The role checks validate with Draft 2020-12, so they need a jsonschema that has it; RSI_PYTHON names such a Python
 * when python3 on PATH has none. Without one these tests fail, never skip.
 */
const PYTHON = process.env.RSI_PYTHON ?? 'python3';
if (spawnSync(PYTHON, ['-I', '-c', 'from jsonschema import Draft202012Validator']).status !== 0)
  throw new Error(`The rsi tests need a Python whose jsonschema has Draft202012Validator; ${PYTHON} has none. Set RSI_PYTHON to one that does.`);

function outline(repo: string, commit: string, font = '微软雅黑') {
  const slide = (title: string, featureIds?: string[]) => ({ title, layout: 'title-bullets',
    points: [{ text: `${title}要点`, ...(featureIds ? { featureIds } : {}), sources: [{ path: 'README.md', lines: '1-2' }] }] });
  return { schemaVersion: 1, project: { repo, commit, name: '示例', oneLiner: '示例项目' }, audience: '开发者',
    style: { slideSize: '16:9', font: { family: font, sizes: { title: 32, subtitle: 24, body: 18, caption: 12 } },
      colors: { primary: '#285B4D', background: '#F7F4EB', accent: '#CBB078', text: '#202D29', source: { path: 'README.md' } },
      layouts: ['title-bullets', 'closing'] },
    sections: [
      { id: 'positioning', title: '定位', status: 'present', slides: [slide('定位')] },
      { id: 'features', title: '功能', status: 'present', slides: [slide('功能', ['F1'])] },
      { id: 'architecture', title: '架构', status: 'present', slides: [slide('架构')] },
      { id: 'getting_started', title: '上手', status: 'present', slides: [slide('上手'), { ...slide('下一步'), layout: 'closing' }] },
      { id: 'screenshots', status: 'not_applicable', reason: '命令行工具，没有界面' },
    ] };
}

/**
 * The gateway's ticket methods on a real ledger. The fake execution methods hand out short job IDs; each is aliased
 * onto a ledger job, and each executor round is a new attempt there, as execution_continue records it.
 */
function ticketGateway() {
  const ledger = new JobLedger(undefined, () => {}), jobs = new Map<string, string>();
  const job = (id: string) => jobs.get(id) ?? jobs.set(id, ledger.prepare({ originSessionId: 'rsi-test', targetSnapshot: { targetId: 'dsh-host' }, input: {} }).job.jobId).get(id)!;
  return {
    ledger, job,
    /** The run's invoke: ticket methods go to the ledger, everything else to the test's fake. */
    invoke: (fake: OutlineRunOptions['invoke']): OutlineRunOptions['invoke'] => async (method, params: any) =>
      method.startsWith('ticket_') ? invokeTicket(ledger, method, { ...params, jobId: job(params.jobId) }) : fake(method, params),
    /** A new executor round on the job; returns that round's ticket tools, as the DSH plugin calls them. */
    round(id: string) {
      const attemptId = ledger.prepare({ originSessionId: 'rsi-test', jobId: job(id), targetSnapshot: { targetId: 'dsh-host' }, input: {} }).attempt.attemptId;
      return (method: string, params: Record<string, unknown> = {}) => invokeTicket(ledger, method, { jobId: job(id), attemptId, sessionId: 'executor-session', ...params });
    },
  };
}
type Executor = ReturnType<ReturnType<typeof ticketGateway>['round']>;

/** What a well-behaved executor does with its ticket tools: mark every pending item done, then submit. */
function handleTicket(executor: Executor, note = '已按意见修改') {
  for (const item of pendingItems(executor('ticket_show'))) executor('ticket_mark', { itemId: item.id, state: 'done', note });
  executor('ticket_submit');
}
const readTicket = async (work: string) => JSON.parse(await readFile(join(work, 'ticket.json'), 'utf8')) as Ticket;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'rsi-outline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  await mkdir(join(project, 'internal'), { recursive: true });
  await writeFile(join(project, 'README.md'), '# 示例\n\n一个命令行工具。\n');
  await writeFile(join(project, 'internal', 'brochure.md'), '现成的宣传稿\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  const commit = git('rev-parse', 'HEAD');
  const role = join(root, 'role');
  await cp(ROLE, role, { recursive: true });
  await mkdir(join(role, 'cases', 'demo'), { recursive: true });
  await writeFile(join(role, 'cases', 'demo', 'case.json'), JSON.stringify({ schemaVersion: 1, id: 'demo', kind: 'original', locked: true,
    input: { repo: 'example/demo', commit, exclude: ['internal'], audience: '开发者' }, features: 'features.json', accepted: null }));
  await writeFile(join(role, 'cases', 'demo', 'features.json'), JSON.stringify({ repo: 'example/demo', commit, confirmation: null,
    features: [{ id: 'F1', name: '命令行入口', sources: [{ path: 'README.md' }] }] }));
  const calls: { method: string; params: any }[] = [];
  return { root, project, role, commit, calls };
}

test('a failed program check goes back to the same task with its evidence, and the next round passes', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '';
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1,
    invoke: gw.invoke(async (method, params: any) => {
      f.calls.push({ method, params });
      if (method === 'execution_submit') {
        work = params.input.cwd;
        await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit, 'Arial')));
        return { jobId: 'job-1' };
      }
      if (method === 'execution_continue') {
        await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
        handleTicket(gw.round('job-1'), '字体改成微软雅黑');
        return { jobId: 'job-1' };
      }
      return { executionStatus: 'completed' };
    }) });
  assert.equal(report.passed, true);
  assert.equal(report.rounds.length, 2);
  assert.deepEqual(report.rounds[0]!.results.filter(r => !r.pass).map(r => r.itemId), ['P2']);
  const submit = f.calls.find(call => call.method === 'execution_submit')!.params;
  assert.equal(submit.targetId, 'dsh-host'); assert.equal(submit.input.agentPreset, 'standard');
  assert.match(submit.input.prompt, /# 产品介绍大纲/, 'the role instructions lead the prompt');
  assert.ok(submit.input.prompt.includes(f.commit));
  assert.match(submit.input.prompt, /自查用的 Python：`\/[^`]+`/, 'the executor gets the checker interpreter by absolute path');
  const bounce = f.calls.find(call => call.method === 'execution_continue')!.params;
  assert.equal(bounce.jobId, 'job-1');
  assert.match(bounce.input.prompt, /`ticket_show`.*`ticket_mark`.*`ticket_submit`/s, 'the executor is pointed at its ticket tools, not given the evidence as text');
  assert.doesNotMatch(bounce.input.prompt, /Arial|ticket\.py/);
  assert.match(submit.input.prompt, /ticket_show/); assert.doesNotMatch(submit.input.prompt, /ticket\.py/);
  const ticket = await readTicket(work);
  assert.deepEqual(ticket, invokeTicket(gw.ledger, 'ticket_get', { originSessionId: 'rsi-test', jobId: gw.job('job-1') }), 'ticket.json is the gateway ticket');
  assert.equal((await stat(join(work, 'ticket.json'))).mode & 0o222, 0, 'and a read-only export');
  assert.equal(ticket.status, 'closed');
  const item = ticket.items.find(i => i.id === 'P1-P2')!;
  assert.match(JSON.stringify(item.evidence), /Arial/);
  assert.deepEqual([item.state, item.log.map(e => `${e.round}:${e.by}:${e.action}`)], ['verified', ['1:host:raised', '2:executor:done', '2:host:verified']]);
  assert.equal(item.log[1]!.note, '字体改成微软雅黑');
  const events = gw.ledger.events('rsi-test', gw.job('job-1')).filter(e => e.type.startsWith('ticket.')).map(e => e.data as Record<string, unknown>);
  assert.deepEqual(gw.ledger.events('rsi-test', gw.job('job-1')).filter(e => e.type.startsWith('ticket.')).map(e => `${e.type}:${(e.data as any).actor}:${(e.data as any).round}`),
    ['ticket.opened:host:1', 'ticket.item_raised:host:1', 'ticket.checked:host:1', 'ticket.revision_started:host:2', 'ticket.item_marked:executor:2',
      'ticket.submitted:executor:2', 'ticket.item_settled:host:2', 'ticket.checked:host:2', 'ticket.closed:host:2'], 'every step is a ledger event');
  assert.deepEqual([events[4]!.itemId, events[4]!.note, events[4]!.sessionId, typeof events[4]!.attemptId], ['P1-P2', '字体改成微软雅黑', 'executor-session', 'string']);
  assert.ok(await stat(join(work, 'project', 'README.md')));
  await assert.rejects(stat(join(work, 'project', 'internal')), 'excluded paths are not in the copy');
  assert.equal(JSON.parse(await readFile(join(work, 'run.json'), 'utf8')).passed, true);
  assert.equal(report.rounds[1]!.outlineSha256, createHash('sha256').update(await readFile(join(work, 'outline.json'))).digest('hex'));
  assert.ok(!report.rounds[1]!.results.some(r => r.itemId === 'D1'), 'no delivered copy, nothing to compare');
});

test('an ACP executor runs a role that trains only its first message, is told the ticket commands for its job, and a role that trains tools or names its presets refuses it', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '';
  const options = { roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'oneagents-acp-grok', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1,
    cli: { command: '/bin/node /x/acp-service.js', url: 'http://127.0.0.1:36814' } };
  // The executor's self-check waits on a tool approval for two polls before it finishes.
  let polls = 0;
  const lines: string[] = [];
  const pending = { requestId: 'prc-check', status: 'pending', kind: 'permission', toolTitle: 'Run python3 -I checks/check_outline.py' };
  const report = await runOutlineCase({ ...options, log: line => lines.push(line), invoke: gw.invoke(async (method, params: any) => {
    f.calls.push({ method, params });
    if (method === 'execution_get' && params.jobId === 'job-1' && polls < 2) { polls++; return { executionStatus: 'working' }; }
    if (method === 'execution_process_requests') return { requests: polls < 2 ? [pending] : [{ ...pending, status: 'answered' }] };
    if (method === 'execution_submit') {
      work = params.input.cwd;
      await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit, 'Arial')));
      return { jobId: 'job-1' };
    }
    if (method === 'execution_continue') {
      await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
      handleTicket(gw.round('job-1'));
      return { jobId: 'job-1' };
    }
    return { executionStatus: 'completed' };
  }) });
  assert.equal(report.passed, true);
  assert.equal(f.calls.find(call => call.method === 'execution_submit')!.params.input.agentPreset, 'oneagents-acp-grok');
  const bounce = f.calls.find(call => call.method === 'execution_continue')!.params.input.prompt as string;
  assert.match(bounce, /`oneagents-conversation` MCP 服务/);
  assert.ok(bounce.includes('`/bin/node /x/acp-service.js ticket mark --job job-1 --url http://127.0.0.1:36814 --id 编号 --state done'), 'the commands name the executor’s own job');
  assert.match(bounce, /只能用这三个工具或这三条命令处理/);
  assert.deepEqual(lines.filter(line => line.includes('prc-check')), ['任务 job-1 的过程请求 prc-check：工具「Run python3 -I checks/check_outline.py」待批准。教练处理：/bin/node /x/acp-service.js process answer --job job-1 --id prc-check approve|reject --note 理由 --url http://127.0.0.1:36814'],
    'a pending request is reported once, with the coach’s command');

  const profile = JSON.parse(await readFile(join(f.role, 'profile.json'), 'utf8'));
  const refuse = async (training: unknown, pattern: RegExp) => {
    await writeFile(join(f.role, 'profile.json'), JSON.stringify({ ...profile, training }));
    await assert.rejects(runOutlineCase({ ...options, invoke: async () => assert.fail('nothing is dispatched') }), pattern);
  };
  await refuse({ layers: ['prompt', 'tools'] }, /trains tools, which only DSH's own presets control/);
  await refuse({ layers: ['prompt'], presets: ['standard'] }, /runs only on standard, not oneagents-acp-grok/);
  await refuse({ layers: ['skills'] }, /layers must include prompt/);
});

test('a delivered copy that differs from the checked outline fails and goes back; matching bytes pass', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '', prompt = '';
  const good = JSON.stringify(outline('example/demo', f.commit));
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1,
    invoke: gw.invoke(async (method, params: any) => {
      const delivered = join(work, '.1agents', 'jobs', 'job-5');
      if (method === 'execution_submit') {
        work = params.input.cwd;
        await mkdir(join(work, '.1agents', 'jobs', 'job-5'), { recursive: true });
        await writeFile(join(work, 'outline.json'), good);
        // Same content as JSON, other bytes: what a stale copy from an earlier round looks like.
        await writeFile(join(work, '.1agents', 'jobs', 'job-5', 'outline.json'), JSON.stringify(JSON.parse(good), null, 2));
        return { jobId: 'job-5' };
      }
      if (method === 'execution_continue') {
        prompt = params.input.prompt;
        await cp(join(work, 'outline.json'), join(delivered, 'outline.json'));
        handleTicket(gw.round('job-5'));
        return { jobId: 'job-5' };
      }
      return { executionStatus: 'completed' };
    }) });
  const first = report.rounds[0]!;
  assert.equal(first.passed, false);
  assert.deepEqual(first.results.filter(r => !r.pass).map(r => r.itemId), ['D1'], 'P1–P7 pass; only the copy differs');
  assert.match(JSON.stringify(first.results.find(r => r.itemId === 'D1')!.evidence), /\.1agents\/jobs\/job-5\/outline\.json/);
  assert.match(prompt, /1 条待处理/);
  assert.equal((await readTicket(work)).items.find(i => i.checkId === 'D1')!.state, 'verified');
  const second = report.rounds[1]!;
  assert.equal(report.passed, true);
  assert.equal(second.results.find(r => r.itemId === 'D1')!.pass, true);
  assert.equal(second.outlineSha256, createHash('sha256').update(good).digest('hex'));
});

test('without bounces left a failed check ends the run, and a failed task is not checked', async t => {
  const f = await fixture(t);
  const bad = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, maxBounces: 0,
    invoke: ticketGateway().invoke(async (method, params: any) => {
      f.calls.push({ method, params });
      if (method === 'execution_submit') return { jobId: 'job-2' };
      return { executionStatus: 'completed' };
    }) });
  assert.equal(bad.passed, false);
  assert.deepEqual(bad.rounds.map(r => r.results.map(x => x.itemId)), [['P0']], 'no outline.json at all');
  assert.ok(!f.calls.some(call => call.method === 'execution_continue'));

  const failed = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs-2'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1,
    invoke: ticketGateway().invoke(async method => method === 'execution_submit' ? { jobId: 'job-3' } : { executionStatus: 'failed' }) });
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.rounds, [{ round: 1, jobId: 'job-3', executionStatus: 'failed', passed: false, results: [] }]);

  const unwatched: unknown[] = [], lines: string[] = [];
  let polls = 0;
  const stuck = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs-3'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, timeoutMs: 5, log: line => lines.push(line),
    invoke: ticketGateway().invoke(async (method, params) => {
      if (method === 'execution_submit') return { jobId: 'job-4' };
      if (method === 'execution_unwatch') { unwatched.push(params); return {}; }
      // One status query fails, as a slow gateway's would; the next ones answer.
      if (method === 'execution_get' && ++polls === 1) throw new Error('The operation was aborted due to timeout');
      return { executionStatus: 'working' };
    }) });
  assert.equal(stuck.passed, false);
  assert.equal(stuck.rounds[0]!.executionStatus, 'timed_out', 'a task that never finishes is recorded, not thrown');
  assert.equal(stuck.stopReason, 'not_completed', 'a failed status query is retried, not a host error');
  assert.ok(polls > 1);
  assert.ok(lines.includes('任务 job-4：查询状态失败（The operation was aborted due to timeout），继续等待'));
  assert.deepEqual(unwatched, [{ originSessionId: 'rsi-test', jobId: 'job-4', reason: 'rsi run 等了 0 分钟没有结束' }], 'the gateway is told the run stopped waiting');
});

test('with QA on, a QA agent in its own session reviews a frozen copy, its issues go back to the executor, and the same QA session re-reviews the revision', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '', reviews = 0;
  const first = outline('example/demo', f.commit), revised = { ...first, project: { ...first.project, oneLiner: '一行命令生成产品介绍' } };
  const review = (verdict: string, issues: unknown[]) => ({ verdict, summary: verdict === 'pass' ? '可以了' : '开头太空泛', issues,
    scores: { 吸引力: verdict === 'pass' ? 4 : 2, 具体: 4, 受众: 4, 结构: 4, 可信: 5, 行动: 4 } });
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: { agentPreset: 'qa-preset' },
    invoke: gw.invoke(async (method, params: any) => {
      f.calls.push({ method, params });
      const qaReview = async () => {
        reviews++;
        await writeFile(join(work, 'reviews', `review-r${reviews}.json`), JSON.stringify(reviews === 1
          ? review('revise', [{ where: 'project/oneLiner', problem: '示例项目四个字说明不了任何事', suggestion: '改成“一行命令生成产品介绍”', severity: 'must' }])
          : { ...review('pass', []), previous: [{ id: 'Q1-1', status: 'fixed', note: '已改' }] }));
        return { jobId: 'qa-1' };
      };
      if (method === 'execution_submit' && params.title.startsWith('质检')) return qaReview();
      if (method === 'execution_continue' && params.jobId === 'qa-1') return qaReview();
      if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(first)); return { jobId: 'job-1' }; }
      if (method === 'execution_continue') { await writeFile(join(work, 'outline.json'), JSON.stringify(revised)); handleTicket(gw.round('job-1'), '改成一行命令生成产品介绍'); return { jobId: 'job-1' }; }
      return { executionStatus: 'completed' };
    }) });
  assert.equal(report.passed, true);
  assert.deepEqual(report.rounds.map(r => [r.round, r.review?.review?.verdict]), [[1, 'revise'], [2, 'pass']]);
  assert.equal(f.calls.filter(call => call.method === 'execution_submit' && call.params.title.startsWith('质检')).length, 1, 'one QA session per task');
  const reReview = f.calls.find(call => call.method === 'execution_continue' && call.params.jobId === 'qa-1')!.params;
  assert.match(reReview.input.prompt, /reviews\/outline-r2\.json/); assert.match(reReview.input.prompt, /previous/);
  assert.deepEqual(report.rounds[1]!.review!.review!.previous, [{ id: 'Q1-1', status: 'fixed', note: '已改' }]);
  assert.match(reReview.input.prompt, /ticket\.json/);
  const ticket = await readTicket(work);
  assert.equal(ticket.status, 'closed');
  assert.deepEqual(ticket.items.map(i => [i.id, i.state, i.log.map(e => `${e.by}:${e.action}`).join(',')]), [['Q1-1', 'verified', 'qa:raised,executor:done,qa:fixed']]);
  assert.deepEqual(ticket.history.filter(h => h.by === 'qa').map(h => h.verdict), ['revise', 'pass']);
  assert.deepEqual(gw.ledger.events('rsi-test', gw.job('job-1')).filter(e => e.type === 'ticket.reviewed').map(e => (e.data as any).qaJobId), ['qa-1', 'qa-1'], 'the QA job is on record');
  assert.equal(report.rounds[1]!.review!.jobId, 'qa-1');
  const qaSubmit = f.calls.find(call => call.method === 'execution_submit' && call.params.title.startsWith('质检'))!.params;
  assert.equal(qaSubmit.input.agentPreset, 'qa-preset');
  assert.equal(qaSubmit.purpose, 'qa_review'); assert.equal(qaSubmit.parentJobRef.jobId, 'job-1', 'QA is a child of the executor job');
  assert.match(qaSubmit.input.prompt, /# 产品介绍大纲 · 质检/, 'the QA role leads the review prompt');
  assert.match(qaSubmit.input.prompt, /reviews\/outline-r1\.json/, 'QA reviews a frozen copy');
  const back = f.calls.find(call => call.method === 'execution_continue' && call.params.jobId === 'job-1')!.params;
  assert.equal(back.jobId, 'job-1', 'the issues go back to the executor session');
  assert.match(back.input.prompt, /1 条待处理（1 条必须改）/); assert.doesNotMatch(back.input.prompt, /一行命令生成产品介绍/, 'the issue itself lives on the ticket');
  assert.equal(JSON.parse(await readFile(join(work, 'reviews', 'outline-r1.json'), 'utf8')).project.oneLiner, '示例项目', 'the pre-QA version is kept');
  assert.equal(JSON.parse(await readFile(join(work, 'reviews', 'outline-r2.json'), 'utf8')).project.oneLiner, '一行命令生成产品介绍');
});

test('a QA agent that edits the outline itself is undone, its edit of the exported ticket changes nothing, and a run without a readable review stops without sending anything back', async t => {
  const f = await fixture(t);
  let work = '';
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {},
    invoke: ticketGateway().invoke(async (method, params: any) => {
      f.calls.push({ method, params });
      if (method === 'execution_submit' && params.title.startsWith('质检')) {
        await writeFile(join(work, 'outline.json'), '{"tampered":true}');
        await rm(join(work, 'ticket.json')); await writeFile(join(work, 'ticket.json'), '{"status":"closed"}'); return { jobId: 'qa-1' };
      }
      if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit))); return { jobId: 'job-1' }; }
      return { executionStatus: 'completed' };
    }) });
  assert.equal(report.passed, false);
  assert.match(report.rounds[0]!.review!.error!, /改动了 outline\.json，已恢复.*读不出来/);
  assert.equal((await readTicket(work)).status, 'stopped', 'the export is rewritten from the gateway ticket, which records how the run ended');
  assert.equal(JSON.parse(await readFile(join(work, 'outline.json'), 'utf8')).schemaVersion, 1, "the executor's outline is restored");
  assert.ok(!f.calls.some(call => call.method === 'execution_continue'));
});

test('a host error mid-run still closes the ticket, writes run.json and the ledger line, then rethrows; the gate does not count the run', async t => {
  const f = await fixture(t), workspace = join(f.root, 'runs'), gw = ticketGateway(), unwatched: unknown[] = [];
  let work = '';
  await assert.rejects(runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace,
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {},
    invoke: gw.invoke(async (method, params: any) => {
      if (method === 'execution_unwatch') { unwatched.push(params); return {}; }
      if (method === 'execution_submit' && params.title.startsWith('质检')) throw new Error('fetch failed: gateway went away');
      if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit))); return { jobId: 'job-1' }; }
      return { executionStatus: 'completed' };
    }) }), /gateway went away/);
  const run = JSON.parse(await readFile(join(work, 'run.json'), 'utf8'));
  assert.deepEqual([run.passed, run.stopReason, run.error, run.rounds.length], [false, 'host_error', 'fetch failed: gateway went away', 1]);
  const ticket = await readTicket(work);
  assert.deepEqual([ticket.status, ticket.stopReason], ['stopped', 'host_error'], 'the ticket is not left in review');
  const ledger = (await readFile(join(workspace, 'product-intro-outline', 'ledger.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LedgerEntry);
  assert.deepEqual(ledger.map(entry => [entry.stopReason, entry.firstDraftPassed]), [['host_error', true]]);
  assert.deepEqual(unwatched, [{ originSessionId: 'rsi-test', jobId: 'job-1', reason: 'rsi run 出错：fetch failed: gateway went away' }],
    'the executor job is handed to the workbench as no longer watched');
});

test('P8-P11 catch the deterministic problems QA used to find, and leave legitimate text alone', async t => {
  const f = await fixture(t), dir = join(f.root, 'checks-case'), project = join(dir, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'README.md'), '# 示例\n\n一个命令行工具。\n');
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
  await writeFile(join(project, 'RELEASE_NOTES.md'), '# Demo v0.9.0\n\n首个版本。\n');
  await writeFile(join(dir, 'features.json'), await readFile(join(f.role, 'cases', 'demo', 'features.json')));
  const run = async (doc: unknown) => {
    await writeFile(join(dir, 'outline.json'), JSON.stringify(doc));
    const out = spawnSync(PYTHON, ['-I', join(f.role, 'checks', 'check_outline.py'), join(dir, 'outline.json'), join(dir, 'features.json'), project], { encoding: 'utf8' });
    return Object.fromEntries((JSON.parse(out.stdout) as { itemId: string; pass: boolean; evidence: any[] }[]).map(r => [r.itemId, r]));
  };
  const point = (text: string) => ({ text, sources: [{ path: 'README.md' }] });
  const clean = outline('example/demo', f.commit) as any;
  clean.sections[0].slides[0].points.push(point('需要 Node.js 22.18.0 以上'), point('部分尺寸仍标注待确认，以现场为准'));
  const ok = await run(clean);
  assert.deepEqual(['P8', 'P9', 'P10', 'P11'].map(id => ok[id]!.pass), [true, true, true, true], 'a runtime version and a stated limitation are not flagged');

  const bad = outline('example/demo', f.commit) as any;
  bad.sections[0].slides[0].points = [1, 2, 3, 4, 5, 6].map(n => point(`第 ${n} 条要点`));
  bad.sections[2].slides[0].points.push(point('联系人与邮箱（待补）'));
  bad.sections[1].slides[0].points.push(point('推送到 main 后自动构建并发布到静态站点'));
  bad.sections[3].slides[0].points.push(point('推送到 main 后，自动构建并发布到静态站点。'));
  bad.sections[3].slides[0].points.push(point('下载 demo-v1.0.0-web.zip 解压即用'));
  const r = await run(bad);
  assert.deepEqual(r.P8!.evidence.map((e: any) => e.path), ['sections/positioning/slides/0']);
  assert.match(JSON.stringify(r.P9!.evidence), /architecture\/slides\/0\/points\/1.*待补/);
  assert.match(JSON.stringify(r.P10!.evidence), /getting_started\/slides\/0\/points\/1.*same text as sections\/features\/slides\/0\/points\/1/, 'punctuation does not hide a repeat');
  assert.match(JSON.stringify(r.P11!.evidence), /demo-v1\.0\.0-web\.zip.*records disagree/, 'release notes say 0.9.0, package.json says 1.0.0');

  await writeFile(join(project, 'RELEASE_NOTES.md'), '# Demo v1.0.0\n');
  assert.equal((await run(bad)).P11!.pass, true, 'a hard-coded version is fine when every record agrees');
  bad.sections[3].slides[0].points.at(-1).text = '下载 demo-v2.0.0-web.zip';
  assert.match(JSON.stringify((await run(bad)).P11!.evidence), /says 2\.0\.0/);
});

/** A run whose QA agent answers each review with the next scripted one; the executor just touches the outline. */
async function scriptedQaRun(f: Awaited<ReturnType<typeof fixture>>, workspace: string, script: (n: number) => unknown, extra: Record<string, unknown> = {}) {
  let work = '', reviews = 0, edits = 0;
  const gw = ticketGateway();
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace,
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {}, ...extra,
    invoke: gw.invoke(async (method, params: any) => {
      const qa = async () => { reviews++; await writeFile(join(work, 'reviews', `review-r${reviews}.json`), JSON.stringify(script(reviews))); return { jobId: 'qa-1' }; };
      if (method === 'execution_submit' && params.title.startsWith('质检')) return qa();
      if (method === 'execution_continue' && params.jobId === 'qa-1') return qa();
      if (method === 'execution_submit' || method === 'execution_continue') {
        if (method === 'execution_submit') work = params.input.cwd;
        const doc = outline('example/demo', f.commit); doc.project.oneLiner = `第 ${++edits} 版`;
        await writeFile(join(work, 'outline.json'), JSON.stringify(doc));
        if (method === 'execution_continue') handleTicket(gw.round('job-1'));
        return { jobId: 'job-1' };
      }
      return { executionStatus: 'completed' };
    }) });
  return { report, reviews };
}

const qaReview = (total: number, previous?: unknown[], proposals?: unknown[]) => ({ verdict: 'revise', summary: '还要改',
  scores: { 吸引力: total - 15, 具体: 3, 受众: 3, 结构: 3, 可信: 3, 行动: 3 },
  issues: [{ where: 'project/oneLiner', problem: '太空泛', suggestion: '写场景加结果', severity: 'must' }],
  ...(previous ? { previous } : {}), ...(proposals ? { proposals } : {}) });

test('revisions continue up to three by default, stop early when the same issue survives two re-reviews, and every run lands in the ledger', async t => {
  const f = await fixture(t), workspace = join(f.root, 'runs');
  const fixedLast = (n: number) => n > 1 ? [{ id: `Q${n - 1}-1`, status: 'fixed' }] : undefined;
  const rising = await scriptedQaRun(f, workspace, n => qaReview(16 + n, fixedLast(n)));
  assert.equal(rising.report.stopReason, 'max_revisions');
  assert.equal(rising.reviews, 4, 'one review plus three re-reviews');

  const partly = [{ id: 'Q1-1', status: 'partly', note: '只改了一半' }];
  const stuck = await scriptedQaRun(f, workspace, n => qaReview(16 + n, n > 1 ? partly : undefined, [{ kind: 'check', text: '同组出处跨页提示重复' }]));
  assert.equal(stuck.report.stopReason, 'stalled');
  assert.equal(stuck.reviews, 3, 'partly in two re-reviews in a row stops before the third revision');

  const flat = await scriptedQaRun(f, workspace, n => qaReview(18, fixedLast(n),
    [{ kind: 'locked', text: '模板锁定的技术架构章挡住了受众分' }]));
  assert.equal(flat.reviews, 3, 'no score gain twice running stops too');
  assert.equal(flat.report.stopReason, 'needs_human', 'QA says a locked item is in the way');
  assert.deepEqual(flat.report.role, { dirty: true }, 'a role directory outside git has no version');

  const ledger = (await readFile(join(workspace, 'product-intro-outline', 'ledger.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LedgerEntry);
  assert.deepEqual(ledger.map(e => e.stopReason), ['max_revisions', 'stalled', 'needs_human']);
  assert.deepEqual(ledger.map(e => e.revisions), [3, 2, 2]);
  assert.deepEqual(ledger[0]!.scores.map(s => Object.values(s).reduce((a, b) => a + b, 0)), [17, 18, 19, 20]);
  assert.equal(ledger[1]!.firstDraftPassed, true); assert.equal(ledger[1]!.mustIssues, 3, 'Q1-1 reopened, Q2-1 done but unconfirmed, Q3-1 open');
  assert.deepEqual(ledger[1]!.proposals, [{ kind: 'check', text: '同组出处跨页提示重复' }]);
  assert.equal(ledger[2]!.phase, 'dev'); assert.equal(ledger[2]!.caseKind, 'original');
});

test('runs started within the same second allocate distinct work directories and clientRequestIds without leaking run-state', async t => {
  const f = await fixture(t), workspace = join(f.root, 'runs');
  const frozenNow = () => new Date('2026-11-27T00:00:00.000Z');
  const seenRequestIds: string[] = [];
  const runOnce = async (index: number) => {
    let work = '', reviews = 0;
    const gw = ticketGateway();
    return runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace,
      targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {}, now: frozenNow,
      invoke: gw.invoke(async (method, params: any) => {
        if (typeof params?.clientRequestId === 'string') seenRequestIds.push(params.clientRequestId);
        if (method === 'execution_submit' && params.title.startsWith('质检')) {
          reviews++;
          await writeFile(join(work, 'reviews', `review-r${reviews}.json`), JSON.stringify({
            verdict: 'pass', summary: `第 ${index} 次通过`, scores: { 吸引力: 4, 具体: 4, 受众: 4, 结构: 4, 可信: 4, 行动: 4 }, issues: [],
          }));
          return { jobId: `qa-${index}` };
        }
        if (method === 'execution_submit') {
          work = params.input.cwd;
          await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
          return { jobId: `job-${index}` };
        }
        return { executionStatus: 'completed' };
      }) });
  };
  const first = await runOnce(1);
  const second = await runOnce(2);
  assert.equal(first.passed, true);
  assert.equal(second.passed, true);
  assert.notEqual(first.workDirectory, second.workDirectory);
  assert.match(first.workDirectory, /demo-20261127T000000Z$/);
  assert.match(second.workDirectory, /demo-20261127T000000Z-2$/);
  assert.ok(seenRequestIds.length >= 4, `expected at least 4 clientRequestIds across 2 runs, got ${seenRequestIds.length}`);
  assert.equal(new Set(seenRequestIds).size, seenRequestIds.length, 'same-second runs must not reuse clientRequestId values');
});

test('a cached l1_crosscheck still applies ticket_checks when a resumed ticket is awaiting checks', async t => {
  const f = await fixture(t), gw = ticketGateway(), workspace = join(f.root, 'runs');
  let work = '';
  // First run: executor times out in round 1 before checks run, leaving ticket stopped from drafting.
  const stopped = await timedOut(f, gw, { qa: {} }, async (method, params: any) => {
    if (method === 'execution_submit') { work = params.input.cwd; return { jobId: 'job-1' }; }
    return method === 'execution_unwatch' ? {} : { executionStatus: 'working' };
  });
  assert.equal(stopped.stopReason, 'not_completed');
  // Seed a clean passing outline and run round 1's DAG into run-state.json as if l1_crosscheck had already been cached
  // before the gateway ticket received ticket_checks (ticket is still stopped from drafting).
  await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
  const { runRoundDag, defaultOutlineWorkflow } = await import('../src/rsi/engine.js');
  const { loadChecklist } = await import('../src/rsi/checklist.js');
  // The outline run always drives the built-in check graph; a role directory has no workflow.json.
  const wf = defaultOutlineWorkflow();
  const cl = await loadChecklist(f.role);
  const checkOut = spawnSync(PYTHON, ['-I', join(work, 'checks', 'check_outline.py'), join(work, 'outline.json'), join(work, 'features.json'), join(work, 'project')], { encoding: 'utf8' });
  const checkResults = JSON.parse(checkOut.stdout) as { itemId: string; pass: boolean; evidence: unknown[] }[];
  await runRoundDag({
    workflow: wf, round: 1, workDirectory: work, mode: 'trial', checklist: cl,
    nodes: wf.nodes.filter(node => node.type === 'program_check' || node.type === 'artifact_digest_check' || node.type === 'ticket_apply_checks'),
    precompleted: [{ round: 1, nodeId: 'produce', inputDigest: 'produce', status: 'completed',
      startedAt: '2026-11-27T00:00:00.000Z', finishedAt: '2026-11-27T00:00:00.000Z', output: { executionStatus: 'completed' } }],
    handlersByType: {
      program_check: async ctx => ({ results: checkResults.filter(r => ctx.checkIds.includes(r.itemId)) }),
      artifact_digest_check: async () => ({ results: [] }),
      ticket_apply_checks: async () => ({ status: 'completed' as const, output: { programPassed: true } }),
    },
  });
  // Resume: even though l1_crosscheck hits cache in run-state.json, ticket is reopened to drafting, so ticket_checks MUST run before QA review.
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: '/nowhere', workspace,
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {}, resume: work,
    invoke: gw.invoke(async (method, params: any) => {
      if (method === 'execution_submit' && params.title.startsWith('质检')) {
        await writeFile(join(work, 'reviews', 'review-r1.json'), JSON.stringify({
          verdict: 'pass', summary: '通过', scores: { 吸引力: 4, 具体: 4, 受众: 4, 结构: 4, 可信: 4, 行动: 4 }, issues: [],
        }));
        return { jobId: 'qa-1' };
      }
      return { executionStatus: 'completed' };
    }) });
  assert.equal(report.passed, true);
  assert.equal(gw.ledger.events('rsi-test', gw.job('job-1')).filter(e => e.type === 'ticket.checked').length, 1);
});

test('the gate opens only after consecutive clean passes on the committed role version, and a test run needs a committed role', async t => {
  const f = await fixture(t), workspace = join(f.root, 'runs');
  const git = (...args: string[]) => execFileSync('git', ['-C', f.role, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'role v1');
  const commit = git('rev-parse', 'HEAD');
  let runs = 0;
  const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({ startedAt: '2026-10-31T00:00:00.000Z', phase: 'dev', caseId: 'demo', caseKind: 'original',
    role: { commit, dirty: false }, passed: true, stopReason: 'passed', firstDraftPassed: true, bounces: 0, revisions: 1,
    scores: [{ 吸引力: 3 }, { 吸引力: 4 }], mustIssues: 0, proposals: [], workDirectory: `/w${++runs}`, ticketPath: '/w/ticket.json', ...over });
  const ledger = join(workspace, 'product-intro-outline', 'ledger.jsonl');
  const write = (entries: LedgerEntry[]) => mkdir(join(workspace, 'product-intro-outline'), { recursive: true })
    .then(() => writeFile(ledger, entries.map(e => JSON.stringify(e)).join('\n') + '\n'));
  const gate = () => checkGate({ roleDirectory: f.role, workspace });

  await write([entry()]);
  assert.match((await gate()).reasons.join('\n'), /1 次运行，需要连续 2 次通过/);
  await write([entry(), entry({ firstDraftPassed: false, proposals: [{ kind: 'locked', text: '模板' }, { kind: 'role', text: '开头' }] })]);
  const blocked = await gate();
  assert.equal(blocked.ready, false);
  assert.match(blocked.reasons.join('\n'), /初稿没有一次通过/); assert.match(blocked.reasons.join('\n'), /1 条提议还没人处理（#1 locked）/);
  await write([entry({ passed: false, stopReason: 'stalled' }), entry(), entry({ proposals: [{ kind: 'role', text: '开头' }] }),
    entry({ role: { commit: 'f'.repeat(40), dirty: false } }), entry({ phase: 'test', caseId: 'demo' })]);
  const open = await gate();
  assert.equal(open.ready, true, 'the two newest dev runs on this version are clean; an older failure and another version do not count');
  assert.deepEqual(open.testCases.find(c => c.caseId === 'demo'), { caseId: 'demo', kind: 'original', result: 'passed' });
  assert.equal(open.testCases.find(c => c.caseId === 'dreammate-network')!.result, 'not_run');

  await write([entry(), entry({ passed: false, stopReason: 'review_failed', startedAt: '2026-10-31T01:00:00.000Z' }),
    entry({ passed: false, stopReason: 'host_error', startedAt: '2026-10-31T02:00:00.000Z' }), entry()]);
  const quota = await gate();
  assert.equal(quota.ready, true, 'a run whose QA task never finished, or whose host failed, says nothing about the role');
  assert.deepEqual(quota.unfinished.map(run => run.stopReason), ['review_failed', 'host_error']);

  // Proposals are read live from the ticket: open ones block, settled ones do not.
  let state = 'open';
  const proposals = [{ kind: 'check' as const, text: '收尾页要有完整地址' }];
  const live = (jobId: string) => entry({ jobId, originSessionId: 'rsi-test', proposals });
  const invoke = async (method: string, params: any) => {
    assert.equal(method, 'ticket_get'); assert.equal(params.originSessionId, 'rsi-test');
    return { proposals: [{ id: 'R1-1', ...proposals[0], raisedInRound: 1, state }] };
  };
  await write([live('job-a'), live('job-b')]);
  const waiting = await checkGate({ roleDirectory: f.role, workspace, invoke });
  assert.equal(waiting.ready, false);
  assert.match(waiting.reasons.join('\n'), /1 条提议还没人处理（R1-1 check），请到任务工作台页面处理（job job-b；教练会话内可用 acp-service ticket proposal --job job-b --id <编号> accept\|reject\|done 处理普通提议）/);
  state = 'rejected';
  assert.equal((await checkGate({ roleDirectory: f.role, workspace, invoke })).ready, true, 'a person settled the proposal on the ticket');

  await writeFile(join(f.role, 'ROLE.md'), '# 改了一句\n', { flag: 'a' });
  const dirty = await gate();
  assert.equal(dirty.ready, false); assert.match(dirty.reasons.join('\n'), /未提交的改动/);
  await assert.rejects(runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace, phase: 'test', qa: {},
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, invoke: async () => ({}) }), /committed with no local changes/);
});

test('an executor that ends its round without submitting the ticket is sent back once with the reason', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '', continues = 0;
  const first = outline('example/demo', f.commit);
  const review = (verdict: string) => ({ verdict, summary: '…', scores: { 吸引力: 4, 具体: 4, 受众: 4, 结构: 4, 可信: 4, 行动: 4 },
    issues: verdict === 'pass' ? [] : [{ where: 'project/oneLiner', problem: '太空泛', suggestion: '写场景', severity: 'must' }],
    ...(verdict === 'pass' ? { previous: [{ id: 'Q1-1', status: 'fixed' }] } : {}) });
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {},
    invoke: gw.invoke(async (method, params: any) => {
      f.calls.push({ method, params });
      const qa = (verdict: string) => writeFile(join(work, 'reviews', `review-r${verdict === 'pass' ? 3 : 1}.json`), JSON.stringify(review(verdict))).then(() => ({ jobId: 'qa-1' }));
      if (method === 'execution_submit' && params.title.startsWith('质检')) return qa('revise');
      if (method === 'execution_continue' && params.jobId === 'qa-1') return qa('pass');
      if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(first)); return { jobId: 'job-1' }; }
      if (method === 'execution_continue' && ++continues === 1) {
        // Editing the export instead of using the tools leaves the gateway ticket as it was.
        await rm(join(work, 'ticket.json')); await writeFile(join(work, 'ticket.json'), '{"status":"ready_for_review"}');
        return { jobId: 'job-1' };
      }
      if (method === 'execution_continue') { handleTicket(gw.round('job-1'), '开头改成场景加结果'); return { jobId: 'job-1' }; }
      return { executionStatus: 'completed' };
    }) });
  assert.equal(report.passed, true);
  assert.deepEqual(report.rounds[1]!.ticketErrors, ['还没有提交任务单（待处理 Q1-1）']);
  assert.equal(report.rounds[1]!.results.length, 0, 'the round goes back unchecked');
  const bounce = f.calls.filter(call => call.method === 'execution_continue' && call.params.jobId === 'job-1')[1]!.params.input.prompt;
  assert.match(bounce, /任务单没有按规定处理/); assert.match(bounce, /还没有提交任务单/); assert.match(bounce, /`ticket_submit`/);
  const ticket = await readTicket(work);
  assert.deepEqual(ticket.items[0]!.log.map(e => `${e.round}:${e.by}:${e.action}`), ['1:qa:raised', '3:executor:done', '3:qa:fixed']);
  assert.equal(ticket.status, 'closed');
  assert.equal(gw.ledger.events('rsi-test', gw.job('job-1')).filter(e => e.type === 'ticket.revision_started').length, 2);

  const once = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs-2'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {},
    invoke: ticketGateway().invoke(async (method, params: any) => {
      if (method === 'execution_submit' && params.title.startsWith('质检')) return qa1();
      if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(first)); return { jobId: 'job-1' }; }
      return method === 'execution_continue' ? { jobId: 'job-1' } : { executionStatus: 'completed' };
    }) });
  async function qa1() { await writeFile(join(work, 'reviews', 'review-r1.json'), JSON.stringify(review('revise'))); return { jobId: 'qa-1' }; }
  assert.equal(once.stopReason, 'max_bounces', 'the bounce counts against maxBounces');
  assert.equal((await readTicket(work)).stopReason, 'max_bounces');
});

test('P12-P15: the closing slide comes last and links what it offers, a title that counts its points is right, and the same sources are not paraphrased twice', async t => {
  const f = await fixture(t), dir = join(f.root, 'checks-case'), project = join(dir, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'README.md'), '# 示例\n\n一个命令行工具。\n');
  await writeFile(join(project, 'GUIDE.md'), '# 指南\n');
  await writeFile(join(dir, 'features.json'), await readFile(join(f.role, 'cases', 'demo', 'features.json')));
  const run = async (doc: unknown) => {
    await writeFile(join(dir, 'outline.json'), JSON.stringify(doc));
    const out = spawnSync(PYTHON, ['-I', join(f.role, 'checks', 'check_outline.py'), join(dir, 'outline.json'), join(dir, 'features.json'), project], { encoding: 'utf8' });
    return Object.fromEntries((JSON.parse(out.stdout) as { itemId: string; pass: boolean; evidence: any[] }[]).map(r => [r.itemId, r]));
  };
  const point = (text: string, path = 'README.md') => ({ text, sources: [{ path }] });
  const ok = outline('example/demo', f.commit) as any;
  ok.sections[3].slides[0].title = '第一步：装好就能用';
  ok.sections[2].slides[0].title = '六个演示场景';
  ok.sections[1].slides[0].points.push(point('运行 npm run dev 打开 TypeScript 项目'), point('客户打开链接就能看到演示'));
  ok.sections[3].slides[0].points.push(point('运行 npm run dev 再看 TypeScript 报错'), point('打开链接就能看到演示', 'GUIDE.md'), point('客户打开链接就能看到演示'));
  ok.sections[3].slides[0].points.pop();
  ok.sections[3].slides[1].title = '下一步：三步开始';
  ok.sections[3].slides[1].points = [point('一'), point('二'), point('三')].map((p, i) => ({ ...p, text: `第${p.text}步` + '子'.repeat(i) }));
  const good = await run(ok);
  assert.deepEqual(['P12', 'P13', 'P14'].map(id => [id, good[id]!.pass, good[id]!.evidence]), [['P12', true, []], ['P13', true, []], ['P14', true, []]],
    'ordinals, counts of things, shared English words and the same text from other sources are fine');

  const bad = structuredClone(ok);
  bad.sections[3].slides[1].title = '下一步：四个动作';
  bad.sections[1].slides[0].points.push(point('演示站可以放到公司自己的服务器或内网'));
  bad.sections[3].slides[0].points.push(point('交给 IT 放到公司自己的服务器或内网即可'));
  const r = await run(bad);
  assert.match(JSON.stringify(r.P13!.evidence), /slides\/1\/title.*四个动作.*3 points/);
  assert.match(JSON.stringify(r.P14!.evidence), /getting_started\/slides\/0\/points\/\d.*features\/slides\/0\/points\/\d.*放到公司自己的服务器或内网/);

  const moved = structuredClone(ok);
  moved.sections[1].slides.push(moved.sections[3].slides.pop());
  const p12 = (await run(moved)).P12!;
  assert.match(JSON.stringify(p12.evidence), /features\/slides\/1.*not the last slide.*getting_started\/slides\/0.*must use the closing layout/);

  // P15: on the closing slide, sending the reader to download something needs the link itself.
  const ending = structuredClone(ok);
  ending.sections[3].slides[1].points = [point('下载离线包：https://github.com/example/demo/releases/latest'), point('想要演示请联系销售同事'),
    point('到仓库 Releases 页下载最新附件'), point('拿源码：源码归档由 GitHub 自动提供')];
  ending.sections[1].slides[0].points.push(point('方案可以下载成图片'));
  const p15 = (await run(ending)).P15!;
  assert.deepEqual(p15.evidence.map((e: any) => e.path), ['sections/getting_started/slides/1/points/2', 'sections/getting_started/slides/1/points/3'],
    'a link, a point without a download, and a download mentioned on another slide all pass');
  assert.equal((await run(ok)).P15!.pass, true);
});

/** A run stopped by its wait running out, for a resume to go on with. */
async function timedOut(f: Awaited<ReturnType<typeof fixture>>, gw: ReturnType<typeof ticketGateway>, options: Partial<OutlineRunOptions>, fake: OutlineRunOptions['invoke']) {
  return runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs'), targetId: 'dsh-host', agentPreset: 'standard',
    originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, timeoutMs: 5, ...options, invoke: gw.invoke(fake) });
}
const review = (verdict: string, previous: unknown[] = []) => ({ verdict, summary: '…', scores: { 吸引力: 4, 具体: 4, 受众: 4, 结构: 4, 可信: 4, 行动: 4 }, previous,
  issues: verdict === 'pass' ? [] : [{ where: 'project/oneLiner', problem: '太空泛', suggestion: '写场景', severity: 'must' }] });

test('a timed-out run goes on with --resume: the ticket reopens, the caller waits again, and the gate counts one run', async t => {
  const f = await fixture(t), gw = ticketGateway(), workspace = join(f.root, 'runs');
  let work = '';
  const stopped = await timedOut(f, gw, {}, async (method, params: any) => {
    if (method === 'execution_submit') { work = params.input.cwd; return { jobId: 'job-1' }; }
    return method === 'execution_unwatch' ? {} : { executionStatus: 'working' };
  });
  assert.equal(stopped.stopReason, 'not_completed');
  assert.equal((await readTicket(work)).status, 'stopped');

  const calls: string[] = [];
  const resume = (fake: OutlineRunOptions['invoke']) => runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: '/nowhere', workspace, targetId: 'dsh-host', agentPreset: 'standard',
    originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, resume: work, invoke: gw.invoke(fake) });
  const report = await resume(async method => {
    calls.push(method);
    await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
    return { executionStatus: 'completed' };
  });
  assert.equal(report.passed, true);
  assert.equal(report.workDirectory, work);
  assert.equal(report.startedAt, stopped.startedAt);
  assert.deepEqual(report.rounds.map(round => round.round), [1], 'the unfinished round is replaced, not added to');
  assert.ok(calls.includes('execution_rewatch'));
  assert.ok(!calls.includes('execution_submit') && !calls.includes('execution_continue'), 'the task kept running; nothing is sent again');
  const types = gw.ledger.events('rsi-test', gw.job('job-1')).map(event => event.type).filter(type => type.startsWith('ticket.') && type !== 'ticket.checked');
  assert.deepEqual(types, ['ticket.opened', 'ticket.stopped', 'ticket.reopened', 'ticket.closed']);
  const lines = (await readFile(join(workspace, 'product-intro-outline', 'ledger.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LedgerEntry);
  assert.deepEqual(lines.map(line => [line.stopReason, line.workDirectory === work]), [['not_completed', true], ['passed', true]]);

  await assert.rejects(resume(async () => ({ executionStatus: 'completed' })), /already passed/);
});

test('the gate reads a resumed run by its latest line', async t => {
  const f = await fixture(t), workspace = join(f.root, 'runs');
  execFileSync('git', ['-C', f.root, 'init', '-q']); execFileSync('git', ['-C', f.root, 'add', 'role']);
  execFileSync('git', ['-C', f.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'role']);
  const commit = execFileSync('git', ['-C', f.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const line = (stopReason: string, workDirectory: string) => JSON.stringify({ startedAt: '2026-11-01T00:00:00Z', phase: 'dev', caseId: 'demo', caseKind: 'original', role: { commit, dirty: false },
    passed: stopReason === 'passed', stopReason, firstDraftPassed: true, bounces: 0, revisions: 0, scores: [], mustIssues: 0, proposals: [], workDirectory, ticketPath: '' });
  await mkdir(join(workspace, 'product-intro-outline'), { recursive: true });
  await writeFile(join(workspace, 'product-intro-outline', 'ledger.jsonl'), [line('not_completed', '/a'), line('passed', '/a'), line('not_completed', '/b')].join('\n') + '\n');
  const gate = await checkGate({ roleDirectory: f.role, workspace });
  assert.deepEqual(gate.devRuns.map(run => run.workDirectory), ['/a']);
  assert.deepEqual(gate.unfinished.map(run => run.workDirectory), ['/b']);
});

test('a resumed revision round is not charged for marks the stopped ticket refused, and a failed task is told to go on', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '', qa = 0;
  const stopped = await timedOut(f, gw, { qa: {}, maxBounces: 0 }, async (method, params: any) => {
    if (method === 'execution_submit' && params.title.startsWith('质检')) {
      qa++;
      await writeFile(join(work, 'reviews', 'review-r1.json'), JSON.stringify(review('revise')));
      return { jobId: 'qa-1' };
    }
    if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit))); return { jobId: 'job-1' }; }
    if (method === 'execution_continue') { f.calls.push({ method: 'round-2', params }); return { jobId: 'job-1' }; }
    if (method === 'execution_unwatch') return {};
    return { executionStatus: f.calls.some(call => call.method === 'round-2') && params.jobId === 'job-1' ? 'working' : 'completed' };
  });
  assert.equal(stopped.stopReason, 'not_completed');
  assert.deepEqual([stopped.rounds.length, stopped.rounds[1]!.executionStatus], [2, 'timed_out']);
  assert.equal(qa, 1);
  const refused = gw.round('job-1');
  assert.throws(() => refused('ticket_mark', { itemId: 'Q1-1', state: 'done', note: '改了' }), /stopped/);

  const sent: any[] = [];
  let status = 'failed', executorRounds = 0;
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: '/nowhere', workspace: join(f.root, 'runs'), targetId: 'dsh-host', agentPreset: 'standard',
    originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {}, maxBounces: 0, resume: work, invoke: gw.invoke(async (method, params: any) => {
      if (method === 'execution_continue' && params.jobId === 'qa-1') {
        await writeFile(join(work, 'reviews', `review-r${JSON.parse(await readFile(join(work, 'ticket.json'), 'utf8')).round}.json`), JSON.stringify(review('pass', [{ id: 'Q1-1', status: 'fixed' }])));
        return { jobId: 'qa-1' };
      }
      if (method === 'execution_continue') {
        sent.push(params);
        status = 'completed';
        // The first go after the resume ends without the ticket, as an executor whose marks were refused would; the next one handles it.
        if (++executorRounds === 2) handleTicket(gw.round('job-1'), '开头改成场景');
        return { jobId: 'job-1' };
      }
      return { executionStatus: params.jobId === 'job-1' ? status : 'completed' };
    }) });
  assert.equal(report.passed, true);
  assert.match(sent[0].input.prompt, /上一轮执行中断了/);
  assert.match(sent[0].input.prompt, /`ticket_submit`/);
  assert.match(sent[1].input.prompt, /还没有提交任务单/);
  assert.deepEqual(report.rounds.map(round => [round.round, round.ticketErrors?.length ?? 0]), [[1, 0], [2, 1], [3, 0]], 'maxBounces 0 did not end the run at the excused round');
});

test('a run stopped in the QA review goes on with that review; QA still running is only waited on again', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '';
  const stopped = await timedOut(f, gw, { qa: {} }, async (method, params: any) => {
    if (method === 'execution_submit' && params.title.startsWith('质检')) return { jobId: 'qa-1' };
    if (method === 'execution_submit') { work = params.input.cwd; await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit))); return { jobId: 'job-1' }; }
    if (method === 'execution_unwatch') return {};
    return { executionStatus: params.jobId === 'qa-1' ? 'working' : 'completed' };
  });
  assert.equal(stopped.stopReason, 'review_failed');
  const calls: string[] = [];
  let polls = 0;
  const report = await runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: '/nowhere', workspace: join(f.root, 'runs'), targetId: 'dsh-host', agentPreset: 'standard',
    originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, qa: {}, resume: work, invoke: gw.invoke(async (method, params: any) => {
      calls.push(method);
      if (method !== 'execution_get' || params.jobId !== 'qa-1') return {};
      if (++polls < 3) return { executionStatus: 'working' };
      await writeFile(join(work, 'reviews', 'review-r1.json'), JSON.stringify(review('pass')));
      return { executionStatus: 'completed' };
    }) });
  assert.equal(report.passed, true);
  assert.deepEqual(report.rounds.map(round => round.round), [1]);
  assert.ok(!calls.includes('execution_continue') && !calls.includes('execution_submit'));
  assert.equal(gw.ledger.events('rsi-test', gw.job('job-1')).filter(event => event.type === 'ticket.checked').length, 1, 'the checks are not merged twice');
});

test('a run the training stopped by its own rules does not resume', async t => {
  const f = await fixture(t), gw = ticketGateway();
  let work = '';
  const stopped = await timedOut(f, gw, { maxBounces: 0 }, async (method, params: any) => {
    if (method === 'execution_submit') { work = params.input.cwd; return { jobId: 'job-1' }; }
    return { executionStatus: 'completed' };
  });
  assert.equal(stopped.stopReason, 'max_bounces');
  await assert.rejects(runOutlineCase({ roleDirectory: f.role, caseId: 'demo', projectPath: '/nowhere', workspace: join(f.root, 'runs'), targetId: 'dsh-host', agentPreset: 'standard',
    originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, resume: work, invoke: gw.invoke(async () => ({})) }), /training's rules/);
});

test('runOutlineCase records route from gateway resultMetadata, ignores transport provider, and carries active durationMs & usage across --resume', async t => {
  const f = await fixture(t), gw = ticketGateway();
  const workspace = join(f.root, 'runs');
  let work = '', tick = 0;
  // Segment 1 (night before): runs 4 seconds then times out with partial usage.
  // Realistic LedgerJobView shape: attempts[].provider is transport 'a2a', model route is in resultMetadata.
  const seg1Times = [new Date('2026-11-26T22:00:00.000Z'), new Date('2026-11-26T22:00:04.000Z')];
  const stopped = await runOutlineCase({
    roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace,
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, timeoutMs: 5,
    concurrency: 2, now: () => seg1Times[Math.min(tick++, seg1Times.length - 1)]!,
    invoke: gw.invoke(async (method, params: any) => {
      if (method === 'execution_submit') { work = params.input.cwd; return { jobId: 'job-m1' }; }
      if (method === 'execution_unwatch') return {};
      if (method === 'execution_get') {
        return {
          executionStatus: 'failed',
          attemptId: 'att-1',
          currentAttemptId: 'att-1',
          attempts: [{ attemptId: 'att-1', provider: 'a2a', targetSnapshot: { provider: 'a2a' }, input: {} }],
          resultMetadata: { provider: 'magpie', model: 'group/deepseek-v4.1', usage: { promptTokens: 400, completionTokens: 100, costUsd: 0.01 } },
        };
      }
      return { executionStatus: 'failed' };
    }),
  });
  assert.equal(stopped.stopReason, 'not_completed');
  assert.deepEqual(stopped.route, { provider: 'magpie', model: 'group/deepseek-v4.1' });
  assert.deepEqual(stopped.usage, { promptTokens: 400, completionTokens: 100, costUsd: 0.01 });
  assert.equal(stopped.durationMs, 4000);

  // Segment 2 (11 hours later next morning): resumes and passes in 3 seconds with new attempt usage.
  let tick2 = 0;
  const seg2Times = [
    new Date('2026-11-27T09:00:00.000Z'),
    new Date('2026-11-27T09:00:01.000Z'),
    new Date('2026-11-27T09:00:02.000Z'),
    new Date('2026-11-27T09:00:03.000Z'),
  ];
  let resumeCalls = 0;
  const resumed = await runOutlineCase({
    roleDirectory: f.role, caseId: 'demo', projectPath: '/nowhere', workspace, resume: work,
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, timeoutMs: 120_000,
    concurrency: 2, now: () => seg2Times[Math.min(tick2++, seg2Times.length - 1)]!,
    invoke: gw.invoke(async (method, params: any) => {
      if (method === 'execution_rewatch') return {};
      if (method === 'execution_continue') {
        await writeFile(join(work, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
        return { jobId: 'job-m1' };
      }
      if (method === 'execution_get') {
        resumeCalls++;
        // First get sees prior failed attempt; after continue, second get returns completed attempt att-2.
        if (resumeCalls === 1) return { executionStatus: 'failed', attemptId: 'att-1' };
        return {
          executionStatus: 'completed',
          attemptId: 'att-2',
          currentAttemptId: 'att-2',
          attempts: [{ attemptId: 'att-2', provider: 'a2a', targetSnapshot: { provider: 'a2a' }, input: {} }],
          resultMetadata: { provider: 'magpie', model: 'group/deepseek-v4.1', usage: { promptTokens: 600, completionTokens: 250, costUsd: 0.025 } },
        };
      }
      return { executionStatus: 'completed' };
    }),
  });
  assert.equal(resumed.passed, true);
  assert.equal(resumed.startedAt, '2026-11-26T22:00:00.000Z');
  assert.equal(resumed.finishedAt, '2026-11-27T09:00:03.000Z');
  assert.equal(resumed.durationMs, 7000, 'durationMs must sum active segments (4s + 3s) and exclude 11h idle gap');

  const lines = (await readFile(join(workspace, 'product-intro-outline', 'ledger.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LedgerEntry);
  const entry = lines.at(-1)!;
  assert.deepEqual(entry.route, { provider: 'magpie', model: 'group/deepseek-v4.1' });
  assert.deepEqual(entry.usage, { promptTokens: 1000, completionTokens: 350, costUsd: 0.035 });
  assert.equal(entry.durationMs, 7000);
  assert.equal(entry.finishedAt, '2026-11-27T09:00:03.000Z');
  assert.equal(entry.reworkRounds, 0);
  assert.equal(entry.env?.nodeVersion, process.version);
  assert.equal(entry.env?.timeoutMs, 120_000);
  assert.equal(entry.env?.concurrency, 2);
  assert.ok(entry.env?.harnessVersion);
});

test('work directory copies rubric.json, check_outline dispatches P16 rubric_lint in isolated work/, and trial observe vs formal block behave dually', async t => {
  const f = await fixture(t);

  // 1) Clean run copies rubric.json into work/ and P16 passes in isolated work/.
  const gwClean = ticketGateway();
  let cleanWork = '';
  const cleanReport = await runOutlineCase({
    roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs-clean'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, mode: 'trial',
    invoke: gwClean.invoke(async (method, params: any) => {
      if (method === 'execution_submit') {
        cleanWork = params.input.cwd;
        await writeFile(join(cleanWork, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
        return { jobId: 'job-r1-clean' };
      }
      return { executionStatus: 'completed' };
    }),
  });
  assert.equal(cleanReport.passed, true);
  assert.ok(await stat(join(cleanWork, 'rubric.json')), 'work/rubric.json must be copied from role directory');
  assert.equal(cleanReport.rounds[0]!.results.find(r => r.itemId === 'P16')?.pass, true);

  // Anti-cheat in copied work/: corrupting work/rubric.json fails P16; removing rubric_lint dispatch from work/checks/check_outline.py stops catching it.
  await writeFile(join(cleanWork, 'rubric.json'), JSON.stringify({ schemaVersion: 1, roleId: 'broken', artifacts: [], criteria: [] }));
  const brokenRun = spawnSync(PYTHON, ['-I', join(cleanWork, 'checks', 'check_outline.py'), join(cleanWork, 'outline.json'), join(cleanWork, 'features.json'), join(cleanWork, 'project')], { cwd: cleanWork, encoding: 'utf8' });
  const brokenResults = JSON.parse(brokenRun.stdout) as { itemId: string; pass: boolean; evidence: unknown[] }[];
  assert.equal(brokenResults.find(r => r.itemId === 'P16')?.pass, false, 'defective work/rubric.json must fail P16');
  const scriptPath = join(cleanWork, 'checks', 'check_outline.py');
  const originalScript = await readFile(scriptPath, 'utf8');
  await writeFile(scriptPath, originalScript.replace('    results.append(run_rubric_lint(ROLE))\n', ''));
  const undispatchedRun = spawnSync(PYTHON, ['-I', scriptPath, join(cleanWork, 'outline.json'), join(cleanWork, 'features.json'), join(cleanWork, 'project')], { cwd: cleanWork, encoding: 'utf8' });
  const undispatchedResults = JSON.parse(undispatchedRun.stdout) as { itemId: string; pass: boolean }[];
  assert.equal(undispatchedResults.some(r => r.itemId === 'P16'), false, 'removing rubric_lint dispatch must stop catching defective rubric.json');

  // 2) Dual test: corrupt role/rubric.json -> trial (observe) passes without sendBack or must ticket item; formal (block) bounces and raises must P1-P16.
  await writeFile(join(f.role, 'rubric.json'), JSON.stringify({ schemaVersion: 1, roleId: 'product-intro-outline', artifacts: [], criteria: [] }));

  const gwTrial = ticketGateway();
  let trialWork = '';
  const trialCalls: string[] = [];
  const trialReport = await runOutlineCase({
    roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs-trial'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, mode: 'trial',
    invoke: gwTrial.invoke(async (method, params: any) => {
      trialCalls.push(method);
      if (method === 'execution_submit') {
        trialWork = params.input.cwd;
        await writeFile(join(trialWork, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
        return { jobId: 'job-r1-trial' };
      }
      return { executionStatus: 'completed' };
    }),
  });
  assert.equal(trialReport.passed, true, 'trial mode must not block on observe-only P16 failure');
  assert.equal(trialReport.rounds.length, 1);
  assert.equal(trialReport.rounds[0]!.results.find(r => r.itemId === 'P16')?.pass, false);
  assert.equal(trialCalls.includes('execution_continue'), false, 'trial mode must not sendBack on P16 failure');
  const trialTicket = await readTicket(trialWork);
  assert.equal(trialTicket.items.some(item => item.severity === 'must'), false, 'trial mode must not open a must item for observe-only P16');

  const gwFormal = ticketGateway();
  let formalWork = '';
  const formalCalls: string[] = [];
  const formalReport = await runOutlineCase({
    roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: join(f.root, 'runs-formal'),
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, mode: 'formal', maxBounces: 1,
    invoke: gwFormal.invoke(async (method, params: any) => {
      formalCalls.push(method);
      if (method === 'execution_submit') {
        formalWork = params.input.cwd;
        await writeFile(join(formalWork, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
        return { jobId: 'job-r1-formal' };
      }
      if (method === 'execution_continue') {
        handleTicket(gwFormal.round('job-r1-formal'), '尝试修复 rubric');
        return { jobId: 'job-r1-formal' };
      }
      return { executionStatus: 'completed' };
    }),
  });
  assert.equal(formalReport.passed, false, 'formal mode must block on P16 failure');
  assert.equal(formalReport.stopReason, 'max_bounces');
  assert.equal(formalCalls.includes('execution_continue'), true, 'formal mode must sendBack on P16 failure');
  const formalTicket = await readTicket(formalWork);
  const p16Item = formalTicket.items.find(item => item.checkId === 'P16');
  assert.ok(p16Item, 'formal mode must raise P16 ticket item');
  assert.equal(p16Item.severity, 'must');

  // 3) Formal calibration.json (where P16 effectiveMode is `block`) must NEVER override `trial: observe` in trial mode.
  const calWorkspace = join(f.root, 'runs-trial-with-cal');
  const calReport = await calibrateRole({ roleDirectory: f.role, workspace: calWorkspace });
  assert.equal(calReport.effectiveModes.P16, 'block');
  const gwTrialWithCal = ticketGateway();
  const trialWithCal = await runOutlineCase({
    roleDirectory: f.role, caseId: 'demo', projectPath: f.project, workspace: calWorkspace,
    targetId: 'dsh-host', agentPreset: 'standard', originSessionId: 'rsi-test', python: PYTHON, pollMs: 1, mode: 'trial',
    invoke: gwTrialWithCal.invoke(async (method, params: any) => {
      if (method === 'execution_submit') {
        await writeFile(join(params.input.cwd, 'outline.json'), JSON.stringify(outline('example/demo', f.commit)));
        return { jobId: 'job-r1-trial-cal' };
      }
      return { executionStatus: 'completed' };
    }),
  });
  assert.equal(trialWithCal.passed, true, 'formal calibration effectiveModes must never override trial observe into block');
});
