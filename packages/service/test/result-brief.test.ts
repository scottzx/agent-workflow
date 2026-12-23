import assert from 'node:assert/strict';
import test from 'node:test';
import {
  boundedSentenceSummary,
  collectTextArtifactPaths,
  generateResultBrief,
  semverAtLeast,
  summarizeCapable,
} from '../src/execution/result-brief.js';
import { formatNotice, type RemoteAgentNotice } from '../src/a2a/notices.js';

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

test('generateResultBrief falls back safely without session reader', () => {
  const out = generateResultBrief({
    resultSummary: '完成实现与测试。',
    sessionReaderExecutable: '/definitely/missing/1session',
    now: () => '2026-03-23T00:00:00.000Z',
  });
  assert.match(out.resultBrief, /完成实现/);
  assert.equal(out.meta.source, 'fallback');
});

test('formatNotice prefers resultBrief and exposes execution_get pointer', () => {
  const notice: RemoteAgentNotice = {
    noticeId: 'n1', originSessionId: 'origin', remote: 'wsl', taskId: 't1', contextId: 'c1', cwd: '/w',
    state: 'TASK_STATE_COMPLETED', result: 'x'.repeat(10_000), resultBrief: '已完成排版与验证。',
    jobId: 'job-1', attemptId: 'att-1', sessionId: 'session-1', createdAt: new Date(0).toISOString(),
  };
  const text = formatNotice(notice);
  assert.ok(text.includes('已完成排版与验证。'));
  assert.ok(!text.includes('x'.repeat(200)));
  assert.match(text, /jobId=job-1/);
  assert.match(text, /attemptId=att-1/);
  assert.match(text, /sessionId=session-1/);
  assert.match(text, /execution_get.*job-1/);
});

