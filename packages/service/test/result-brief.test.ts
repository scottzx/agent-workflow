import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  boundedSentenceSummary,
  collectTextArtifactPaths,
  generateResultBrief,
  resetSessionReaderVersionCache,
  sanitizeNoticeBrief,
  semverAtLeast,
  summarizeCapable,
} from '../src/execution/result-brief.js';
import { attemptFailureNoticeResult, formatNotice, type RemoteAgentNotice } from '../src/a2a/notices.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { readableErrorDigest } from '../src/safe-error-summary.js';

const baseNotice: RemoteAgentNotice = {
  noticeId: 'n1', originSessionId: 'origin', remote: 'wsl', taskId: 't1', contextId: 'c1', cwd: '/w',
  state: 'TASK_STATE_COMPLETED', result: '已完成。', createdAt: new Date(0).toISOString(),
};

test('semverAtLeast gates summarize capability (0.12.14 vs 0.12.15)', () => {
  assert.equal(summarizeCapable('0.12.14'), false);
  assert.equal(summarizeCapable('0.12.15'), true);
  assert.equal(summarizeCapable('0.12.13'), false);
  assert.equal(semverAtLeast('1.0.0', '0.12.15'), true);
});

test('boundedSentenceSummary respects 500 chars and sentence boundary', () => {
  const text = '第一句结束。第二句也要结束。' + 'x'.repeat(600);
  const out = boundedSentenceSummary(text, 80);
  assert.ok(out.length <= 81);
  assert.ok(out.includes('。') || out.endsWith('…'));
  const longNoPunctuation = '汉字'.repeat(400);
  const clipped = boundedSentenceSummary(longNoPunctuation, 500);
  assert.ok(clipped.length <= 501);
  assert.ok(clipped.endsWith('…'));
});

test('collectTextArtifactPaths orders and dedupes text artifacts and skips raw web/code sources', () => {
  const paths = collectTextArtifactPaths({
    resultArtifacts: [
      { path: 'out/summary.md', mediaType: 'text/markdown' },
      { path: 'out/summary.md' },
      { path: 'out/deck.html', mediaType: 'text/html' },
      { path: 'out/report.css', mediaType: 'text/css' },
      { path: 'out/app.js', mediaType: 'text/javascript' },
      { path: 'out/icon.svg', mediaType: 'image/svg+xml' },
      { path: 'out/binary.bin', mediaType: 'application/octet-stream' },
      { path: 'notes.txt' },
    ],
    structuredResultRef: 'reports/final.json',
  });
  assert.deepEqual(paths, ['out/summary.md', 'notes.txt', 'reports/final.json']);
});

test('sanitizeNoticeBrief summarizes HTML, fenced code, and large JSON without leaking source into completed notices', () => {
  const html = '<!doctype html>\n<html lang="zh-CN"><head><title>代差</title><style>:root{--paper:#F3EFE6}</style></head><body>hi</body></html>';
  assert.equal(
    sanitizeNoticeBrief(html, { executionStatus: 'completed' }),
    '已生成 HTML 文档《代差》（正文为源码，请按 jobId 查详情）。',
  );
  assert.ok(!sanitizeNoticeBrief(html, { executionStatus: 'completed' }).includes('--paper'));
  assert.equal(
    sanitizeNoticeBrief('<div>no title</div>', { executionStatus: 'completed' }),
    '已生成 HTML 文档（正文为源码，请按 jobId 查详情）。',
  );
  assert.equal(
    sanitizeNoticeBrief('```ts\nexport const x = 1;\n```', { executionStatus: 'completed', artifactPaths: ['src/a.ts'] }),
    '已输出代码内容（产物：src/a.ts；请按 jobId 查详情）。',
  );
  assert.equal(
    sanitizeNoticeBrief('```markdown\n已完成全部核验。\n```', { executionStatus: 'completed' }),
    '已完成全部核验。',
  );
  const bigJson = JSON.stringify({ status: 'ok', payload: 'x'.repeat(200) });
  assert.equal(
    sanitizeNoticeBrief(bigJson, { executionStatus: 'completed' }),
    '已返回结构化 JSON 数据（请按 jobId 查详情）。',
  );
  // Failures must never mask diagnostic payloads.
  assert.ok(sanitizeNoticeBrief(bigJson, { executionStatus: 'failed' }).includes('"status":"ok"'));
});

test('formatNotice prefers resultBrief once with pure KV locators and no duplicate execution_get pointer', () => {
  const notice: RemoteAgentNotice = {
    ...baseNotice,
    result: 'x'.repeat(10_000), resultBrief: '已完成排版与验证。',
    jobId: 'job-1', attemptId: 'att-1', sessionId: 'session-1',
  };
  const text = formatNotice(notice);
  assert.equal(text.split('已完成排版与验证。').length - 1, 1, 'resultBrief appears exactly once');
  assert.ok(!text.includes('x'.repeat(200)));
  assert.ok(!text.includes('execution_get'));
  assert.ok(!text.includes('任务定位信息：'));
  const kv = text.split('\n---\n').at(-1)!.split('\n');
  assert.deepEqual(kv, [
    'noticeId=n1',
    'jobId=job-1',
    'attemptId=att-1',
    'sessionId=session-1',
    'state=TASK_STATE_COMPLETED',
  ]);
});

test('without a brief the notice falls back to a <=500 char sentence-bounded summary and keeps the 48KiB boundary', () => {
  const chinese = '这是完整的第一句话。'.repeat(120);
  const fallback = formatNotice({ ...baseNotice, result: chinese, jobId: 'job-fallback' });
  const body = fallback.split('\n\n')[1]!;
  assert.ok(body.length <= 500, `body length ${body.length} should be <= 500`);
  assert.ok(body.includes('。') || body.endsWith('…'));
  assert.ok(!fallback.includes(chinese));

  const huge = '中文🙂'.repeat(40_000);
  const bounded = formatNotice({ ...baseNotice, result: huge });
  assert.ok(Buffer.byteLength(bounded) < 64 * 1024);
  assert.ok(!bounded.includes('\uFFFD'));
  assert.match(bounded, /正文较长/);
  assert.ok(!bounded.includes(huge));
});

test('failure notices keep the readableErrorDigest / PR #181 failure line and never render a fabricated brief', () => {
  const failure = { category: 'quota' as const, message: 'Provider quota exhausted.', retryable: false, code: 'QUOTA' };
  const text = formatNotice({ ...baseNotice, state: 'TASK_STATE_FAILED', result: '半截输出', error: failure });
  assert.ok(text.includes('失败原因：Provider quota exhausted.'));
  assert.match(text, /category=quota/);
  assert.ok(!text.includes('任务已完成'));
  const attemptFailed = formatNotice({
    ...baseNotice, state: 'TASK_STATE_FAILED',
    result: attemptFailureNoticeResult({ jobId: 'job-1', attemptId: 'att-1', jobExecutionStatus: 'input_required', failure }),
    error: failure,
    attemptFailure: { jobId: 'job-1', attemptId: 'att-1', jobExecutionStatus: 'input_required' },
  });
  assert.ok(attemptFailed.includes(readableErrorDigest(failure)), 'attempt-failed wakeups still carry the whitelisted digest');
  assert.ok(!attemptFailed.includes('resultBrief'));
});

async function fakeReader(t: TestContext, version: string, behavior: 'summarize' | 'fail'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-reader-'));
  const script = join(dir, '1session');
  t.after(async () => { resetSessionReaderVersionCache(script); await rm(dir, { recursive: true, force: true }); });
  const body = behavior === 'summarize'
    ? `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1session ${version}"; exit 0; fi\nif [ "$1" = "summarize" ]; then echo '{"brief":"来自 summarize 的完成摘要。"}'; exit 0; fi\nexit 1\n`
    : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1session ${version}"; exit 0; fi\nexit 7\n`;
  await writeFile(script, body, 'utf8');
  await chmod(script, 0o755);
  return script;
}

test('1session >= 0.12.15 uses summarize; 0.12.13 and failing readers fall back with a recorded reason', async t => {
  resetSessionReaderVersionCache();
  const capable = await fakeReader(t, '0.12.15', 'summarize');
  const enabled = generateResultBrief({ resultSummary: '兜底说明。', sessionId: 'session-1', sessionReaderExecutable: capable });
  assert.equal(enabled.resultBrief, '来自 summarize 的完成摘要。');
  assert.equal(enabled.meta.source, 'summarize');
  assert.equal(enabled.meta.sessionReaderVersion, '0.12.15');

  const old = await fakeReader(t, '0.12.13', 'summarize');
  const disabled = generateResultBrief({ resultSummary: '旧版兜底说明。', sessionId: 'session-1', sessionReaderExecutable: old });
  assert.equal(disabled.meta.source, 'fallback');
  assert.ok(disabled.meta.warnings?.includes('session_reader_below_0.12.15'));
  assert.ok(disabled.resultBrief.includes('旧版兜底说明'));

  const failing = await fakeReader(t, '0.12.15', 'fail');
  const degraded = generateResultBrief({ resultSummary: '失败兜底说明。', sessionId: 'session-1', sessionReaderExecutable: failing });
  assert.equal(degraded.meta.source, 'fallback');
  assert.ok(degraded.meta.warnings?.includes('summarize_failed'));
  assert.ok(degraded.resultBrief.includes('失败兜底说明'));

  const missing = generateResultBrief({ resultSummary: '不存在兜底说明。', sessionId: 'session-1', sessionReaderExecutable: '/definitely/missing/1session' });
  assert.equal(missing.meta.source, 'fallback');
  assert.ok(missing.meta.warnings?.length);
  assert.ok(missing.resultBrief.includes('不存在兜底说明'));
});

test('multiple text artifacts are aggregated deterministically with observable warnings', async t => {
  resetSessionReaderVersionCache();
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-artifacts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'first.md'), '第一份报告已完成排版。', 'utf8');
  await writeFile(join(dir, 'second.txt'), '第二份清单已核验通过。', 'utf8');
  const out = generateResultBrief({
    cwd: dir,
    resultSummary: '忽略这个兜底。',
    resultArtifacts: [
      { path: 'first.md', mediaType: 'text/markdown' },
      { path: 'second.txt', mediaType: 'text/plain' },
      { path: 'missing.md', mediaType: 'text/markdown' },
    ],
    sessionReaderExecutable: '/definitely/missing/1session',
  });
  assert.ok(out.resultBrief.includes('第一份报告已完成排版'));
  assert.ok(out.resultBrief.includes('第二份清单已核验通过'));
  assert.deepEqual(out.meta.textArtifactPaths, ['first.md', 'second.txt', 'missing.md']);
  assert.ok(out.meta.warnings?.includes('multi_text_artifacts:3'));
  assert.ok(out.meta.warnings?.includes('artifact_unreadable:missing.md'));
});

test('M1: real 0.12.15 contract resolves symlinked package.json without --version and parses nested summary.text', async t => {
  resetSessionReaderVersionCache();
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-01215-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const pkgRoot = join(dir, 'pkg');
  const binDir = join(pkgRoot, 'dist', 'bin');
  const linkDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  await mkdir(linkDir, { recursive: true });
  await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@1agents/session-reader', version: '0.12.15' }), 'utf8');
  const realBin = join(binDir, '1session.js');
  const script = `#!/usr/bin/env node
if (process.argv[2] === '--version') process.exit(1);
if (process.argv[2] === 'summarize') {
  console.log(JSON.stringify({ ok: true, summary: { text: '来自 0.12.15 嵌套 summary.text 的完成摘要。' } }));
  process.exit(0);
}
process.exit(2);
`;
  await writeFile(realBin, script, 'utf8');
  await chmod(realBin, 0o755);
  const linkPath = join(linkDir, '1session');
  await symlink(realBin, linkPath);
  t.after(() => resetSessionReaderVersionCache(linkPath));

  const out = generateResultBrief({
    executionStatus: 'completed',
    resultSummary: '不应使用兜底。',
    sessionId: 'session-01215',
    sessionReaderExecutable: linkPath,
  });
  assert.equal(out.meta.source, 'summarize');
  assert.equal(out.meta.sessionReaderVersion, '0.12.15');
  assert.equal(out.resultBrief, '来自 0.12.15 嵌套 summary.text 的完成摘要。');

  // Unrelated package.json with another name must never be mistaken for @1agents/session-reader.
  const wrongPkg = join(dir, 'wrong');
  await mkdir(join(wrongPkg, 'bin'), { recursive: true });
  await writeFile(join(wrongPkg, 'package.json'), JSON.stringify({ name: '@other/pkg', version: '9.9.9' }), 'utf8');
  const wrongBin = join(wrongPkg, 'bin', '1session');
  await writeFile(wrongBin, '#!/bin/sh\nexit 1\n', 'utf8');
  await chmod(wrongBin, 0o755);
  t.after(() => resetSessionReaderVersionCache(wrongBin));
  const wrongOut = generateResultBrief({
    executionStatus: 'completed',
    resultSummary: '未误认版本。',
    sessionId: 'session-wrong',
    sessionReaderExecutable: wrongBin,
  });
  assert.equal(wrongOut.meta.source, 'fallback');
  assert.equal(wrongOut.meta.sessionReaderVersion, undefined);
});

test('M2: non-completed terminal states skip summarize and never emit 完成 placeholder or override failure text', async t => {
  resetSessionReaderVersionCache();
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-noncompleted-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const marker = join(dir, 'summarize-called');
  const bin = join(dir, '1session');
  await writeFile(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1session 0.12.15"; exit 0; fi
if [ "$1" = "summarize" ]; then echo called > "${marker}"; echo '{"summary":{"text":"should not be called"}}'; exit 0; fi
exit 1
`, 'utf8');
  await chmod(bin, 0o755);
  t.after(() => resetSessionReaderVersionCache(bin));

  const failed = generateResultBrief({ executionStatus: 'failed', sessionId: 'sess-fail', sessionReaderExecutable: bin });
  const canceled = generateResultBrief({ executionStatus: 'canceled', sessionId: 'sess-cancel', sessionReaderExecutable: bin });
  const rejected = generateResultBrief({ executionStatus: 'rejected', sessionId: 'sess-reject', sessionReaderExecutable: bin });
  assert.equal(failed.meta.source, 'fallback');
  assert.ok(failed.meta.warnings?.includes('summarize_skipped_non_completed'));
  assert.match(failed.resultBrief, /已失败/);
  assert.doesNotMatch(failed.resultBrief, /已完成/);
  assert.match(canceled.resultBrief, /已取消/);
  assert.doesNotMatch(canceled.resultBrief, /已完成/);
  assert.match(rejected.resultBrief, /被拒绝/);
  assert.doesNotMatch(rejected.resultBrief, /已完成/);
  const unknownStatus = generateResultBrief({ sessionReaderExecutable: '/definitely/missing/1session' });
  assert.match(unknownStatus.resultBrief, /已结束/);
  assert.doesNotMatch(unknownStatus.resultBrief, /已完成/);
  await assert.rejects(() => readFile(marker, 'utf8'));

  const failedNotice = formatNotice({
    ...baseNotice,
    state: 'TASK_STATE_FAILED',
    result: '原始失败说明',
    resultBrief: '不应覆盖失败原因的 brief',
  });
  assert.ok(failedNotice.includes('原始失败说明'));
  assert.ok(!failedNotice.includes('不应覆盖失败原因的 brief'));
});

test('M2: PPT executionNotice on non-completed state preserves full partial summary and omits resultBrief', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-ppt-'));
  const gateway = new RemoteAgentGateway({ stateDirectory: dir, port: 0, remotes: {} });
  t.after(async () => { await gateway.close(); await rm(dir, { recursive: true, force: true }); });
  const prepared = gateway.ledger.prepare({
    originSessionId: 'origin-ppt',
    targetSnapshot: { targetId: 'ppt-host' },
    input: { prompt: 'make ppt' },
  });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: prepared.attempt.attemptId }, { executionStatus: 'failed' });
  const partialSummary = '渲染失败。\n\n已完成：文字稿已保存\n未完成：最终 PPT 未通过验收';
  (gateway as any).executionNotice({
    sourceId: gateway.ledger.sourceId,
    jobId: prepared.job.jobId,
    attemptId: prepared.attempt.attemptId,
    originSessionId: 'origin-ppt',
    revision: 'r1',
    executionStatus: 'failed',
    phase: 'failed',
    children: [],
    input: { projectName: 'Demo' },
    humanReviews: [],
  }, partialSummary, []);
  assert.equal(gateway.ledger.getAttempt(prepared.attempt.attemptId).result?.resultBrief, undefined);
  const notices = (gateway as any).state.executionNotices as Array<{ text: string; resultBrief?: string; resultSummary: string }>;
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.resultBrief, undefined);
  assert.ok(notices[0]!.text.includes(partialSummary));
  assert.doesNotMatch(notices[0]!.text, /任务已完成/);
});

test('M3: readBoundedTextFile enforces strict realpath cwd boundary and refuses missing cwd, prefix bypass, and symlinks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-boundary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const allowed = join(dir, 'packages', 'servic');
  const siblingPrefix = join(dir, 'packages', 'service');
  const outside = join(dir, 'outside');
  await mkdir(allowed, { recursive: true });
  await mkdir(siblingPrefix, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(siblingPrefix, 'report.md'), 'PREFIX_LEAK_SECRET', 'utf8');
  await writeFile(join(outside, 'secret.md'), 'SYMLINK_LEAK_SECRET', 'utf8');
  await symlink(join(outside, 'secret.md'), join(allowed, 'escape.md'));
  await writeFile(join(allowed, 'ok.md'), 'ALLOWED_REPORT_TEXT', 'utf8');

  const noCwd = generateResultBrief({
    resultArtifacts: [{ path: join(allowed, 'ok.md'), mediaType: 'text/markdown' }],
    resultSummary: 'NO_CWD_FALLBACK',
    sessionReaderExecutable: '/definitely/missing/1session',
  });
  assert.equal(noCwd.resultBrief, 'NO_CWD_FALLBACK');
  assert.ok(noCwd.meta.warnings?.includes(`artifact_unreadable:${join(allowed, 'ok.md')}`));

  const escaped = generateResultBrief({
    cwd: allowed,
    resultArtifacts: [
      { path: join(siblingPrefix, 'report.md'), mediaType: 'text/markdown' },
      { path: 'escape.md', mediaType: 'text/markdown' },
      { path: 'ok.md', mediaType: 'text/markdown' },
    ],
    resultSummary: 'FALLBACK',
    sessionReaderExecutable: '/definitely/missing/1session',
  });
  assert.equal(escaped.resultBrief, 'ALLOWED_REPORT_TEXT');
  assert.ok(!escaped.resultBrief.includes('PREFIX_LEAK_SECRET'));
  assert.ok(!escaped.resultBrief.includes('SYMLINK_LEAK_SECRET'));
});

test('S2/S3/S4: excludes binary final-report.pdf, preserves emoji surrogate pairs, and sanitizes sessionId line', () => {
  const paths = collectTextArtifactPaths({
    resultArtifacts: [
      { path: 'final-report.pdf', mediaType: 'application/pdf' },
      { path: 'final-report-no-mime.pdf' },
      { path: 'summary.png', mediaType: 'image/png' },
      { path: 'report.pptx' },
      { path: 'final.bin', mediaType: 'application/octet-stream' },
      { path: 'final-report.md', mediaType: 'text/markdown' },
    ],
    structuredResultRef: { pdf: 'final-report.pdf', md: 'notes/final.md' },
  });
  assert.deepEqual(paths, ['final-report.md', 'notes/final.md']);

  const emojis = '😀'.repeat(10);
  const clipped = boundedSentenceSummary(emojis, 8);
  assert.ok(clipped.length <= 8);
  assert.ok(clipped.endsWith('…'));
  assert.doesNotMatch(clipped, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);

  const rawSessionId = `sess-1\ninjected=${'x'.repeat(300)}`;
  const noticeText = formatNotice({ ...baseNotice, sessionId: rawSessionId });
  const sessionLine = noticeText.split('\n').find(line => line.startsWith('sessionId='));
  assert.ok(sessionLine);
  assert.ok(!sessionLine.includes('\n'));
  assert.ok(sessionLine.length <= 'sessionId='.length + 200);
});

test('collectTextArtifactPaths excludes internal result-metadata.*.json while keeping business JSON artifacts', () => {
  const metaPath = '/workspace/.1agents/jobs/job-1/result-metadata.task-1.json';
  assert.deepEqual(
    collectTextArtifactPaths({
      resultArtifacts: [
        { path: metaPath, mediaType: 'application/json' },
        { path: 'reports/final.json', mediaType: 'application/json' },
      ],
      structuredResultRef: metaPath,
    }),
    ['reports/final.json'],
  );
  assert.deepEqual(
    collectTextArtifactPaths({
      structuredResultRef: {
        meta: metaPath,
        report: 'reports/final.json',
      },
    }),
    ['reports/final.json'],
  );
});

test('generateResultBrief ignores on-disk result-metadata.*.json and prefers prose resultSummary over non-prose JSON artifacts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'result-brief-meta-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const jobDir = join(dir, '.1agents', 'jobs', 'job-1');
  await mkdir(jobDir, { recursive: true });
  const metaPath = join(jobDir, 'result-metadata.task-1.json');
  await writeFile(metaPath, JSON.stringify({ version: 1, producer: '1agents/a2a-host', padding: 'x'.repeat(240) }), 'utf8');
  const oldReader = await fakeReader(t, '0.12.13', 'summarize');

  const crBrief = generateResultBrief({
    cwd: dir,
    executionStatus: 'completed',
    sessionId: 'session-cr',
    sessionReaderExecutable: oldReader,
    structuredResultRef: metaPath,
    resultSummary: '## VERDICT\nPASS\n\n## MUST\n无',
  });
  assert.match(crBrief.resultBrief, /## VERDICT/);
  assert.match(crBrief.resultBrief, /PASS/);
  assert.ok(!crBrief.resultBrief.includes('已返回结构化 JSON 数据'));
  assert.equal(crBrief.meta.textArtifactPaths, undefined);

  const jsonArtifactPath = join(jobDir, 'compliance.json');
  await writeFile(jsonArtifactPath, JSON.stringify({ checks: 'ok', payload: 'y'.repeat(240) }), 'utf8');
  const preferProse = generateResultBrief({
    cwd: dir,
    executionStatus: 'completed',
    sessionId: 'session-json',
    sessionReaderExecutable: oldReader,
    resultArtifacts: [{ path: jsonArtifactPath, mediaType: 'application/json' }],
    resultSummary: '已完成全部合规检查，无阻塞项。',
  });
  assert.equal(preferProse.resultBrief, '已完成全部合规检查，无阻塞项。');
  assert.ok(preferProse.meta.warnings?.includes('brief_summary_over_non_prose_artifact'));

  const noProse = generateResultBrief({
    cwd: dir,
    executionStatus: 'completed',
    sessionId: 'session-json-only',
    sessionReaderExecutable: oldReader,
    resultArtifacts: [{ path: jsonArtifactPath, mediaType: 'application/json' }],
    resultSummary: '',
  });
  assert.equal(noProse.resultBrief, '已返回结构化 JSON 数据（请按 jobId 查详情）。');
});
