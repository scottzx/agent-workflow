import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  boundedSentenceSummary,
  collectTextArtifactPaths,
  generateResultBrief,
  resetSessionReaderVersionCache,
  semverAtLeast,
  summarizeCapable,
} from '../src/execution/result-brief.js';
import { attemptFailureNoticeResult, formatNotice, type RemoteAgentNotice } from '../src/a2a/notices.js';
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

test('collectTextArtifactPaths orders and dedupes text artifacts', () => {
  const paths = collectTextArtifactPaths({
    resultArtifacts: [
      { path: 'out/summary.md', mediaType: 'text/markdown' },
      { path: 'out/summary.md' },
      { path: 'out/binary.bin', mediaType: 'application/octet-stream' },
      { path: 'notes.txt' },
    ],
    structuredResultRef: 'reports/final.json',
  });
  assert.deepEqual(paths, ['out/summary.md', 'notes.txt', 'reports/final.json']);
});

test('formatNotice prefers resultBrief and exposes fixed ids plus execution_get pointer', () => {
  const notice: RemoteAgentNotice = {
    ...baseNotice,
    result: 'x'.repeat(10_000), resultBrief: '已完成排版与验证。',
    jobId: 'job-1', attemptId: 'att-1', sessionId: 'session-1',
  };
  const text = formatNotice(notice);
  assert.ok(text.includes('已完成排版与验证。'));
  assert.ok(!text.includes('x'.repeat(200)));
  assert.match(text, /jobId=job-1/);
  assert.match(text, /attemptId=att-1/);
  assert.match(text, /sessionId=session-1/);
  assert.match(text, /execution_get \{"originSessionId":"origin","jobId":"job-1"\}/);
  const locator = JSON.parse(text.split('\n').at(-1)!);
  assert.equal(locator.resultBrief, '已完成排版与验证。');
  assert.equal(locator.jobId, 'job-1');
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
