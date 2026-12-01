/**
 * Host-independent regression coverage for "reject with a reason and continue the child session".
 *
 * It only imports pure modules (process-requests / native-approvals / prompt-input), so it runs in CI without a
 * linked DeepSeek Harness install — unlike adapter.test.mjs, which needs the real host packages.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { acpFromProcessView } from '../dist/process-requests.js';
import { buildApprovalRejectionNotice } from '../dist/native-approvals.js';
import { selectPromptInput } from '../dist/prompt-input.js';

function view(extra = {}) {
  return { requestId: 'prc-1', jobId: 'job-1', kind: 'permission', status: 'answered', deadlineAt: '2099-01-01T00:00:00.000Z', ...extra };
}

test('acpFromProcessView(permission) forwards a trimmed note and stopTask:true, otherwise keeps the old shape', () => {
  assert.deepEqual(acpFromProcessView('permission', view({ answer: { clientRequestId: 'c', outcome: 'approved' } })), { outcome: 'approved' });
  assert.deepEqual(acpFromProcessView('permission', view({ answer: { clientRequestId: 'c', outcome: 'rejected', note: '  不要删除构建目录  ' } })),
    { outcome: 'rejected', note: '不要删除构建目录' });
  assert.deepEqual(acpFromProcessView('permission', view({ answer: { clientRequestId: 'c', outcome: 'rejected', note: '高危', stopTask: true } })),
    { outcome: 'rejected', note: '高危', stopTask: true });
  // Whitespace-only note carries no reason and must not add a note key.
  assert.deepEqual(acpFromProcessView('permission', view({ answer: { clientRequestId: 'c', outcome: 'rejected', note: '   ' } })), { outcome: 'rejected' });
  // No answer keeps the cancelled default; closed requests also collapse to cancelled.
  assert.deepEqual(acpFromProcessView('permission', view({ status: 'expired' })), { outcome: 'cancelled' });
  assert.deepEqual(acpFromProcessView('permission', view({ status: 'cancelled' })), { outcome: 'cancelled' });
  assert.deepEqual(acpFromProcessView('permission', view({ answer: { clientRequestId: 'c', outcome: 'cancelled' } })), { outcome: 'cancelled' });
});

test('acpFromProcessView does not pollute question/plan branches with note/stopTask', () => {
  assert.deepEqual(acpFromProcessView('question', view({ kind: 'question', answer: { clientRequestId: 'c', outcome: 'accepted', answers: { Q: 'A' }, note: 'x', stopTask: true } })),
    { outcome: 'accepted', answers: { Q: 'A' } });
  assert.deepEqual(acpFromProcessView('question', view({ kind: 'question', status: 'cancelled' })), { outcome: 'cancelled' });
  assert.deepEqual(acpFromProcessView('plan', view({ kind: 'plan', answer: { clientRequestId: 'c', outcome: 'approved', note: 'x', stopTask: true } })), { outcome: 'approved' });
  assert.deepEqual(acpFromProcessView('plan', view({ kind: 'plan', answer: { clientRequestId: 'c', outcome: 'rejected', note: 'x' } })), { outcome: 'rejected' });
  assert.deepEqual(acpFromProcessView('plan', view({ kind: 'plan', status: 'expired' })), { outcome: 'abandoned' });
});

test('buildApprovalRejectionNotice builds a structured immutable 1agents-acp notice', () => {
  const message = buildApprovalRejectionNotice({ requestId: 'prc-42', toolName: 'bash', note: '不要删除构建目录' });
  assert.equal(message.id, 'approval-reject:prc-42');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, '1agents-acp');
  assert.equal(message.source.form, 'notice');
  assert.equal(message.source.rpcId, 'approval-reject:prc-42');
  assert.ok(message.source.summary.length > 0 && message.source.summary.length <= 120);
  const text = message.content.map(block => block.text).join('\n');
  assert.match(text, /bash/);
  assert.match(text, /不要删除构建目录/);
  assert.match(text, /不要.*重复|调整方案/);
});

test('buildApprovalRejectionNotice cleans control characters and bounds the reason', () => {
  const messy = '  第一行\u0000\u0007  \n\n第二行\t结束  ';
  const clean = buildApprovalRejectionNotice({ requestId: 'prc-1', toolName: 'write_file', note: messy });
  const text = clean.content.map(block => block.text).join('\n');
  // No NUL/BEL/tab survive; runs of whitespace collapse to a single space in the reason line.
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text), false);
  assert.match(text, /第一行 第二行 结束/);

  const longReason = '很长的理由'.repeat(500);
  const bounded = buildApprovalRejectionNotice({ requestId: 'prc-2', toolName: 'bash', note: longReason });
  const boundedText = bounded.content.map(block => block.text).join('\n');
  assert.ok(boundedText.length < longReason.length, 'the reason is bounded');
  assert.match(boundedText, /…/, 'a truncated reason ends with an ellipsis');
  assert.ok(bounded.source.summary.length <= 120);
});

test('the rejection notice is forwardable through selectPromptInput (1agents-acp source)', () => {
  const notice = buildApprovalRejectionNotice({ requestId: 'prc-7', toolName: 'bash', note: '改用只读命令' });
  const messages = [
    { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'previous' }] },
    notice,
  ];
  const selection = selectPromptInput(messages, new Set());
  assert.equal(selection.kind, 'prompt');
  assert.equal(selection.input.length, 1);
  assert.equal(selection.input[0].id, 'approval-reject:prc-7');
  assert.match(selection.text, /bash/);
  assert.match(selection.text, /改用只读命令/);
});
