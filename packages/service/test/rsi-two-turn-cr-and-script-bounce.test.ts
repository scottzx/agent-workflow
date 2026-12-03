import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildRubricObserveFollowUpPrompt,
  formatScriptGateBounceFeedback,
  sanitizeBounceLog,
  validateCrStage1Gate,
} from '../src/rsi/cr-two-turn.js';
import { runRoundDag, workflowSchema, type WorkflowNode } from '../src/rsi/engine.js';

function graph(nodes: WorkflowNode[], entry = nodes[0]!.id) {
  return workflowSchema.parse({
    schemaVersion: 1,
    entry,
    nodes,
    cycles: {
      programBounce: { from: nodes[nodes.length - 1]!.id, to: entry, when: 'block_failed' },
      qaRevise: { from: nodes[nodes.length - 1]!.id, to: entry, when: 'verdict_revise' },
    },
    policies: {
      trial: { maxProgramBounces: 1, maxQaRevisions: 3, enforceObserveAsBlock: false, requireQa: true, collectProposals: true, allowExternalHandoff: false },
      formal: { maxProgramBounces: 2, maxQaRevisions: 2, enforceObserveAsBlock: true, requireQa: true, collectProposals: false, allowExternalHandoff: true },
    },
  });
}

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rsi-two-turn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('validateCrStage1Gate accepts only a uniquely-PASS, MUST-clear, VERIFIED_CHECKS-nonempty report', () => {
  const pass = ['## VERDICT', 'PASS', '', '## MUST', '无', '', '## VERIFIED_CHECKS', '- pnpm build 退出码 0', '- l1-gate 退出码 0'].join('\n');
  const ok = validateCrStage1Gate(pass);
  assert.equal(ok.passed, true);
  assert.equal(ok.verdict, 'PASS');
  assert.equal(ok.verifiedChecksCount, 2);
  assert.equal(ok.mustClear, true);

  const nonePass = ['## VERDICT', 'PASS', '', '## MUST', 'none', '', '## VERIFIED_CHECKS', '- checked build'].join('\n');
  assert.equal(validateCrStage1Gate(nonePass).passed, true);

  const changes = ['## VERDICT', 'CHANGES_REQUESTED', '', '## MUST', '- **[M1]** packages/service/src/x.ts 绕过校验', '', '## VERIFIED_CHECKS', '- 读了 diff'].join('\n');
  const c = validateCrStage1Gate(changes);
  assert.equal(c.passed, false);
  assert.equal(c.verdict, 'CHANGES_REQUESTED');
  assert.match(c.reason ?? '', /verdict_not_pass|CHANGES_REQUESTED/);

  const nonEmptyMust = ['## VERDICT', 'PASS', '', '## MUST', '- **[M1]** engine.ts 漏掉 fail-closed', '', '## VERIFIED_CHECKS', '- 读了 diff'].join('\n');
  const nm = validateCrStage1Gate(nonEmptyMust);
  assert.equal(nm.passed, false);
  assert.equal(nm.mustClear, false);
  assert.match(nm.reason ?? '', /must/);

  const missingVerified = ['## VERDICT', 'PASS', '', '## MUST', 'none'].join('\n');
  const mv = validateCrStage1Gate(missingVerified);
  assert.equal(mv.passed, false);
  assert.match(mv.reason ?? '', /verified/i);

  const dual = ['## VERDICT', 'PASS', 'CHANGES_REQUESTED', '', '## MUST', '无', '', '## VERIFIED_CHECKS', '- x'].join('\n');
  const d = validateCrStage1Gate(dual);
  assert.equal(d.passed, false);
  assert.match(d.reason ?? '', /dual|verdict/i);

  const missingVerdict = ['## MUST', '无', '', '## VERIFIED_CHECKS', '- x'].join('\n');
  assert.equal(validateCrStage1Gate(missingVerdict).passed, false);

  const emptyVerified = ['## VERDICT', 'PASS', '', '## MUST', 'none', '', '## VERIFIED_CHECKS', '无'].join('\n');
  const ev = validateCrStage1Gate(emptyVerified);
  assert.equal(ev.passed, false);
  assert.equal(ev.verifiedChecksCount, 0);
  assert.match(ev.reason ?? '', /verified/i);
});

test('buildRubricObserveFollowUpPrompt reuses the session and only asks for RUBRIC_OBSERVE C1-C6', () => {
  const prompt = buildRubricObserveFollowUpPrompt();
  assert.match(prompt, /## RUBRIC_OBSERVE/);
  for (const id of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']) assert.match(prompt, new RegExp(id));
  assert.match(prompt, /path:line/);
  assert.match(prompt, /rubric\.json/);
  assert.match(prompt, /复用|不要重复重跑|不重跑/);
  assert.match(prompt, /observe-only/);
  const custom = buildRubricObserveFollowUpPrompt({ rubricPath: '/tmp/custom-rubric.json' });
  assert.match(custom, /\/tmp\/custom-rubric\.json/);
});

test('sanitizeBounceLog redacts credentials deterministically and caps length', () => {
  const dirty = [
    'BUILD FAILED at packages/service/src/x.ts:12',
    'Authorization: Bearer tok_live_ABC123',
    'password=hunter2',
    'api token: tok_live_XYZ',
    'cookie: sessionid=deadbeefcafe',
    'normal line stays',
  ].join('\n');
  const clean = sanitizeBounceLog(dirty);
  assert.doesNotMatch(clean, /tok_live_ABC123/);
  assert.doesNotMatch(clean, /hunter2/);
  assert.doesNotMatch(clean, /tok_live_XYZ/);
  assert.doesNotMatch(clean, /deadbeefcafe/);
  assert.match(clean, /\[REDACTED\]/);
  assert.match(clean, /BUILD FAILED/);
  assert.match(clean, /normal line stays/);

  // Deterministic: same input, same output.
  assert.equal(sanitizeBounceLog(dirty), clean);

  const capped = sanitizeBounceLog('x'.repeat(5000), 4000);
  assert.ok(capped.length <= 4000, `len=${capped.length}`);
  assert.ok(capped.length > 3900, `len=${capped.length}`);
  // Default cap is 4000 chars.
  assert.ok(sanitizeBounceLog('y'.repeat(9000)).length <= 4000);
});

test('formatScriptGateBounceFeedback carries exit code, redacts and caps, and RoundDagResult surfaces bounceFeedback', async t => {
  const feedback = formatScriptGateBounceFeedback({
    checkId: 'l1_deterministic',
    exitCode: 1,
    stderr: `Error: build failed\npassword=hunter2\nAuthorization: Bearer tok_live_ABC\n${'y'.repeat(6000)}`,
    summary: 'script gate failed',
  });
  assert.match(feedback, /退出码=1/);
  assert.match(feedback, /l1_deterministic/);
  assert.doesNotMatch(feedback, /hunter2/);
  assert.doesNotMatch(feedback, /tok_live_ABC/);
  assert.match(feedback, /\[REDACTED\]/);
  assert.ok(feedback.length < 6000, `feedback should be capped, got ${feedback.length}`);

  const dir = await tempDir(t);
  const result = await runRoundDag({
    workflow: graph([
      { id: 'produce', type: 'executor_turn' },
      { id: 'l1_deterministic', type: 'program_check', checks: ['l1_deterministic'], dependsOn: ['produce'] },
    ]),
    round: 1,
    workDirectory: dir,
    mode: 'formal',
    handlersById: {
      produce: async () => ({ status: 'completed' }),
      l1_deterministic: async () => ({
        results: [{ itemId: 'l1_deterministic', pass: false, evidence: [{ message: 'build failed' }] }],
        bounceFeedback: formatScriptGateBounceFeedback({ checkId: 'l1_deterministic', exitCode: 1, stderr: 'boom token=tok_live_ZZZ' }),
      }),
    },
  });
  assert.equal(result.blocked, true);
  assert.equal(result.records.find(record => record.nodeId === 'l1_deterministic')?.status, 'failed');
  assert.ok(result.bounceFeedback);
  assert.match(result.bounceFeedback!, /l1_deterministic/);
  assert.match(result.bounceFeedback!, /\[REDACTED\]/);
  assert.doesNotMatch(result.bounceFeedback!, /tok_live_ZZZ/);
});

test('runRoundDag gates qa_rubric_observe on cr_passed and records cr_stage1_not_passed', async t => {
  const g = graph([
    { id: 'cross_model_cr', type: 'qa_session_review' },
    { id: 'rubric_observe', type: 'qa_rubric_observe', dependsOn: ['cross_model_cr'], when: 'cr_passed', continueSessionFrom: 'cross_model_cr' },
    { id: 'ready_for_human', type: 'ticket_apply_review', dependsOn: ['cross_model_cr'] },
  ], 'cross_model_cr');

  const passDir = await tempDir(t);
  const ran: string[] = [];
  const passRun = await runRoundDag({
    workflow: g,
    round: 1,
    workDirectory: passDir,
    mode: 'trial',
    handlersById: {
      cross_model_cr: async () => ({ status: 'completed', crStage1Passed: true }),
      rubric_observe: async () => { ran.push('rubric_observe'); return { status: 'completed' }; },
      ready_for_human: async () => { ran.push('ready_for_human'); return { status: 'completed' }; },
    },
  });
  assert.equal(passRun.records.find(record => record.nodeId === 'rubric_observe')?.status, 'completed');
  assert.equal((passRun.records.find(record => record.nodeId === 'cross_model_cr')?.output as Record<string, unknown>).crStage1Passed, true);
  assert.ok(ran.includes('rubric_observe'));
  assert.equal(passRun.records.find(record => record.nodeId === 'ready_for_human')?.status, 'completed');

  const failDir = await tempDir(t);
  const failRun = await runRoundDag({
    workflow: g,
    round: 1,
    workDirectory: failDir,
    mode: 'trial',
    handlersById: {
      cross_model_cr: async () => ({ status: 'completed', crStage1Passed: false }),
      rubric_observe: async () => { throw new Error('rubric_observe must not run when stage 1 did not pass'); },
      ready_for_human: async () => ({ status: 'completed' }),
    },
  });
  const skip = failRun.records.find(record => record.nodeId === 'rubric_observe');
  assert.equal(skip?.status, 'skipped');
  assert.equal(skip?.skipReason, 'cr_stage1_not_passed');
  assert.equal(failRun.records.find(record => record.nodeId === 'ready_for_human')?.status, 'completed');
  assert.equal(failRun.blocked, false);
});

test('a pr-delivery-shaped check graph loads rubric_observe as observe-only and never blocks the human gate', async t => {
  // The role package no longer carries a workflow; this is the same v1 check graph as an in-memory
  // primitive, so the observe-only semantics stay testable without a role-local workflow.json.
  const prDeliveryGraph = workflowSchema.parse({
    schemaVersion: 1,
    entry: 'implement',
    nodes: [
      { id: 'learnings_lookup', type: 'learnings_lookup', checks: ['learnings_lookup'] },
      { id: 'implement', type: 'executor_turn', dependsOn: ['learnings_lookup'], requireTicketSubmit: false },
      { id: 'l1_gate', type: 'program_check', checks: ['l1_deterministic'], dependsOn: ['implement'] },
      { id: 'draft_pr', type: 'executor_turn', dependsOn: ['l1_gate'], when: 'checks_passed' },
      { id: 'cross_model_cr', type: 'qa_session_review', dependsOn: ['draft_pr'], when: 'checks_passed' },
      { id: 'rubric_observe', type: 'qa_rubric_observe', dependsOn: ['cross_model_cr'], when: 'cr_passed', continueSessionFrom: 'cross_model_cr' },
      { id: 'ready_for_human', type: 'ticket_apply_review', dependsOn: ['cross_model_cr'] },
    ],
    cycles: {
      programBounce: { from: 'l1_gate', to: 'implement', when: 'block_failed' },
      qaRevise: { from: 'cross_model_cr', to: 'implement', when: 'verdict_revise' },
    },
    policies: {
      trial: { maxProgramBounces: 1, maxQaRevisions: 2, enforceObserveAsBlock: false, requireQa: true, collectProposals: true, allowExternalHandoff: false },
      formal: { maxProgramBounces: 2, maxQaRevisions: 5, enforceObserveAsBlock: true, requireQa: true, collectProposals: false, allowExternalHandoff: true },
    },
  });
  const observe = prDeliveryGraph.nodes.find(node => node.id === 'rubric_observe');
  assert.equal(observe?.type, 'qa_rubric_observe');
  assert.deepEqual(observe?.dependsOn, ['cross_model_cr']);
  assert.equal(observe?.when, 'cr_passed');
  assert.equal(observe?.continueSessionFrom, 'cross_model_cr');
  assert.deepEqual(prDeliveryGraph.nodes.find(node => node.id === 'ready_for_human')?.dependsOn, ['cross_model_cr']);

  const loaded = prDeliveryGraph;
  assert.equal(loaded.nodes.find(node => node.id === 'rubric_observe')?.type, 'qa_rubric_observe');

  // Stage-1 not passed: rubric_observe is skipped, but the human gate still runs and the round is not blocked.
  const dir = await tempDir(t);
  const calls: string[] = [];
  const result = await runRoundDag({
    workflow: loaded,
    round: 1,
    workDirectory: dir,
    mode: 'trial',
    handlersById: {
      learnings_lookup: async () => ({ status: 'completed' }),
      implement: async () => ({ status: 'completed' }),
      l1_gate: async () => ({ results: [{ itemId: 'l1_deterministic', pass: true, evidence: [] }] }),
      draft_pr: async () => ({ status: 'completed' }),
      cross_model_cr: async () => ({ status: 'completed', crStage1Passed: false }),
      rubric_observe: async () => { calls.push('rubric_observe'); return { status: 'completed' }; },
      ready_for_human: async () => { calls.push('ready_for_human'); return { status: 'completed' }; },
    },
  });
  const observeRecord = result.records.find(record => record.nodeId === 'rubric_observe');
  assert.equal(observeRecord?.status, 'skipped');
  assert.equal(observeRecord?.skipReason, 'cr_stage1_not_passed');
  assert.equal(calls.includes('rubric_observe'), false);
  assert.equal(result.records.find(record => record.nodeId === 'ready_for_human')?.status, 'completed');
  assert.equal(calls.includes('ready_for_human'), true);
  assert.equal(result.blocked, false);
});

test('sanitizeBounceLog redacts prefixed credential keys and multi-word secret values', () => {
  const dirty = [
    'access_token=plainaccess123',
    'refresh_token: plainrefresh456',
    'GITHUB_TOKEN=plaingithub789',
    'AWS_SECRET_ACCESS_KEY=plainaws000',
    'client_secret=plainclient111',
    'db_password= plaindb222',
    'api_token=plainapi333',
    'password=my secret NNN',
    'Authorization: Bearer plainbearer444',
    'normal tail line',
  ].join('\n');
  const clean = sanitizeBounceLog(dirty);
  for (const leaked of [
    'plainaccess123',
    'plainrefresh456',
    'plaingithub789',
    'plainaws000',
    'plainclient111',
    'plaindb222',
    'plainapi333',
    'my secret NNN',
    'secret NNN',
    'plainbearer444',
  ]) {
    assert.doesNotMatch(clean, new RegExp(leaked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `leaked: ${leaked}`);
  }
  assert.match(clean, /\[REDACTED\]/);
  assert.match(clean, /normal tail line/);
  // Deterministic.
  assert.equal(sanitizeBounceLog(dirty), clean);
});

test('validateCrStage1Gate supports inline `## VERDICT: VALUE` headings and still rejects dual/illegal values', () => {
  const inlinePass = ['## VERDICT: PASS', '## MUST: 无', '## VERIFIED_CHECKS: - l1-gate exit 0'].join('\n');
  const ok = validateCrStage1Gate(inlinePass);
  assert.equal(ok.passed, true);
  assert.equal(ok.verdict, 'PASS');
  assert.equal(ok.mustClear, true);
  assert.equal(ok.verifiedChecksCount, 1);

  const inlineChanges = ['## VERDICT: CHANGES_REQUESTED', '## MUST: 无', '## VERIFIED_CHECKS: - 读了 diff'].join('\n');
  const c = validateCrStage1Gate(inlineChanges);
  assert.equal(c.passed, false);
  assert.equal(c.verdict, 'CHANGES_REQUESTED');
  assert.match(c.reason ?? '', /verdict_not_pass/);

  const inlineDual = ['## VERDICT: PASS CHANGES_REQUESTED', '## MUST: 无', '## VERIFIED_CHECKS: - x'].join('\n');
  const d = validateCrStage1Gate(inlineDual);
  assert.equal(d.passed, false);
  assert.match(d.reason ?? '', /dual|verdict/i);

  const duplicateInline = ['## VERDICT: PASS', '## VERDICT: CHANGES_REQUESTED', '## MUST: 无', '## VERIFIED_CHECKS: - x'].join('\n');
  assert.equal(validateCrStage1Gate(duplicateInline).passed, false);
  assert.match(validateCrStage1Gate(duplicateInline).reason ?? '', /duplicate|verdict/i);

  const illegalInline = ['## VERDICT: LGTM', '## MUST: 无', '## VERIFIED_CHECKS: - x'].join('\n');
  const illegal = validateCrStage1Gate(illegalInline);
  assert.equal(illegal.passed, false);
  assert.equal(illegal.verdict, undefined);
  assert.match(illegal.reason ?? '', /verdict_value_missing/);
});

test('validateCrStage1Gate fails closed on fenced blockers and blank `## MUST`', () => {
  const fencedBlocker = [
    '## VERDICT',
    'PASS',
    '## MUST',
    '```',
    '- **[M1]** packages/service/src/x.ts 绕过校验',
    '```',
    '## VERIFIED_CHECKS',
    '- 读了 diff',
  ].join('\n');
  const fenced = validateCrStage1Gate(fencedBlocker);
  assert.equal(fenced.passed, false);
  assert.equal(fenced.mustClear, false);
  assert.equal(fenced.reason, 'must_not_clear');

  const blankMust = ['## VERDICT', 'PASS', '## MUST', '', '## VERIFIED_CHECKS', '- 读了 diff'].join('\n');
  const blank = validateCrStage1Gate(blankMust);
  assert.equal(blank.passed, false);
  assert.equal(blank.mustClear, false);
  assert.equal(blank.reason, 'must_not_clear');

  // A clear-nothing phrase inside a fence is still non-clear because the fence itself is non-clear.
  const fencedNone = ['## VERDICT', 'PASS', '## MUST', '```', 'none', '```', '## VERIFIED_CHECKS', '- x'].join('\n');
  const fn = validateCrStage1Gate(fencedNone);
  assert.equal(fn.passed, false);
  assert.equal(fn.reason, 'must_not_clear');
});

function observeGraph() {
  return graph([
    { id: 'cross_model_cr', type: 'qa_session_review' },
    { id: 'rubric_observe', type: 'qa_rubric_observe', dependsOn: ['cross_model_cr'], when: 'cr_passed', continueSessionFrom: 'cross_model_cr' },
    { id: 'ready_for_human', type: 'ticket_apply_review', dependsOn: ['cross_model_cr'] },
  ], 'cross_model_cr');
}

test('qa_rubric_observe is observe-only: handler `failed` never blocks the round or the human gate', async t => {
  const dir = await tempDir(t);
  const result = await runRoundDag({
    workflow: observeGraph(),
    round: 1,
    workDirectory: dir,
    mode: 'formal',
    handlersById: {
      cross_model_cr: async () => ({ status: 'completed', crStage1Passed: true }),
      rubric_observe: async () => ({ status: 'failed', error: 'rubric parse failed' }),
      ready_for_human: async () => ({ status: 'completed' }),
    },
  });
  const observe = result.records.find(record => record.nodeId === 'rubric_observe');
  assert.equal(observe?.status, 'failed');
  assert.notEqual(observe?.blockingFailure, true);
  assert.equal(result.blocked, false);
  assert.equal(result.records.find(record => record.nodeId === 'ready_for_human')?.status, 'completed');
});

test('qa_rubric_observe is observe-only: a throwing handler never aborts runRoundDag or blocks the human gate', async t => {
  const dir = await tempDir(t);
  const result = await runRoundDag({
    workflow: observeGraph(),
    round: 1,
    workDirectory: dir,
    mode: 'formal',
    handlersById: {
      cross_model_cr: async () => ({ status: 'completed', crStage1Passed: true }),
      rubric_observe: async () => { throw new Error('observe exploded'); },
      ready_for_human: async () => ({ status: 'completed' }),
    },
  });
  const observe = result.records.find(record => record.nodeId === 'rubric_observe');
  assert.equal(observe?.status, 'failed');
  assert.notEqual(observe?.blockingFailure, true);
  assert.match(observe?.error ?? '', /observe exploded/);
  assert.equal(result.blocked, false);
  assert.equal(result.records.find(record => record.nodeId === 'ready_for_human')?.status, 'completed');
});

test('qa_rubric_observe is observe-only: a missing handler records skipped/no_observe_handler and never blocks', async t => {
  const dir = await tempDir(t);
  const result = await runRoundDag({
    workflow: observeGraph(),
    round: 1,
    workDirectory: dir,
    mode: 'formal',
    handlersById: {
      cross_model_cr: async () => ({ status: 'completed', crStage1Passed: true }),
      ready_for_human: async () => ({ status: 'completed' }),
    },
  });
  const observe = result.records.find(record => record.nodeId === 'rubric_observe');
  assert.equal(observe?.status, 'skipped');
  assert.equal(observe?.skipReason, 'no_observe_handler');
  assert.equal(result.blocked, false);
  assert.equal(result.records.find(record => record.nodeId === 'ready_for_human')?.status, 'completed');
});
