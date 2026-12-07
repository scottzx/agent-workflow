/**
 * PR-D2: `role-distiller` upgrades from a single trajectory source to **two post-hoc evidence sources** —
 * the 1session trajectory brief ("how it was done") and the 1ACP gate evidence ("what bounced and why") —
 * and turns the gate signals into four grounded backflow sinks (role checks, solution cards, backlog rows,
 * golden-baseline traps).
 *
 * These cases fail on a half-migrated package: prose that names only the trajectory, a checklist that lost
 * one of the nine pre-existing locks, a "backflow" section that never reaches the real machine contracts
 * (`compileKnowledgeIndex` / `backlogEntrySchema`), or a card/backlog format the repository would reject.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadChecklist } from '../src/rsi/checklist.js';
import { addBacklogEntry, backlogEntrySchema, loadBacklog } from '../src/rsi/backlog.js';
import { compileKnowledgeIndex } from '../src/rsi/compile.js';
import { projectRoleToWorktree, validateSkillFrontmatter } from '../src/roles/worktree-projection.js';
import { roleSkillProfileSchema } from '../src/roles/skills.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const roleDir = join(repoRoot, '.1agents', 'roles', 'role-distiller');
const exemplarId = 'session-rescuer-20261207-gatefeed';

/** The nine checks that existed before PR-D2: five founding locks + Batch 3B's two + two field lessons. */
const PRE_EXISTING_CHECKS = [
  'exemplar_readonly',
  'env_parameterized',
  'skill_frontmatter_valid',
  'business_card_compact',
  'golden_baseline_ready',
  'trajectory_brief_consumed',
  'improvement_backlog_ready',
  'profile_schema_strict',
  'business_card_exemplar_digest',
] as const;
const DUAL_SOURCE_CHECKS = ['gate_evidence_consumed', 'distill_backflow_grounded'] as const;

/** Prose every one of ROLE.md / QA.md / SKILL.md must carry, or the package is only half migrated. */
const GATE_SOURCE_PROSE = [
  'gate-evidence.json',
  'artifacts/gate-evidence.md',
  'DEGRADED: gate-evidence unavailable',
  'distillSignals',
  'reviewChains',
] as const;

/** The four grounded sinks plus the machine keys a human needs to run `rsi backlog add` directly. */
const BACKFLOW_PROSE = ['sourceRef', 'solution-card', 'docs/solutions', 'kind', 'layer', 'golden-baseline.md'] as const;

/** A host path in a role declaration is an environment leak the role itself forbids. */
const HOST_PATH = /(?:^|[\s`("'])\/(?:Users|home|Volumes|private)\/|^[A-Za-z]:\\\\/m;

async function readRoleFile(...segments: string[]): Promise<string> {
  return readFile(join(roleDir, ...segments), 'utf8');
}

test('the dual-source package projects, validates its skill frontmatter and loads as checklist v2', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-role-distiller-dual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });

  const projected = await projectRoleToWorktree({ roleDir, worktreeDir: root });
  assert.equal(projected.roleId, 'role-distiller');
  assert.deepEqual(projected.skills.map(skill => skill.name), ['role-distiller']);
  assert.ok(projected.digest.length > 0, 'projection reports a digest of what it wrote');

  const projectedSkill = await readFile(join(root, '.agents', 'skills', 'role-distiller', 'SKILL.md'), 'utf8');
  assert.notEqual(projectedSkill.charCodeAt(0), 0xfeff, 'SKILL.md must not start with a UTF-8 BOM');
  const frontmatter = validateSkillFrontmatter(projectedSkill, 'role-distiller');
  assert.equal(frontmatter.name, 'role-distiller');
  assert.ok(frontmatter.description.trim().length > 0, 'description must stay non-empty');
  assert.match(frontmatter.description, /gate/i, 'the description must advertise the second evidence source');

  const checklist = await loadChecklist(roleDir);
  assert.equal(checklist.schemaVersion, 2);
  assert.equal(checklist.roleId, 'role-distiller');
  // The four original artifact kinds survive; the optional fifth one is additive.
  for (const artifact of ['role_draft', 'business_card', 'improvement_backlog', 'golden_baseline']) {
    assert.ok(checklist.artifacts.includes(artifact), `artifact ${artifact} must survive`);
  }
  assert.ok(checklist.artifacts.includes('solution_cards_draft'), 'the optional solution-card artifact is declared');

  // profile.json stays inside the strict schema: no roleId, no lifecycle, one skill.
  const profile = JSON.parse(await readRoleFile('profile.json')) as Record<string, unknown>;
  assert.equal(roleSkillProfileSchema.safeParse(profile).success, true);
  assert.equal(roleSkillProfileSchema.safeParse({ ...profile, roleId: 'role-distiller' }).success, false);
  assert.equal(roleSkillProfileSchema.safeParse({ ...profile, lifecycle: { mode: 'persistent' } }).success, false);
});

test('all eleven checks are complete, uniquely identified and carry provenance for the audit', async () => {
  const checklist = await loadChecklist(roleDir);
  assert.equal(checklist.items.length, PRE_EXISTING_CHECKS.length + DUAL_SOURCE_CHECKS.length,
    'PR-D2 adds exactly two checks and removes none');
  assert.equal(new Set(checklist.items.map(item => item.id)).size, checklist.items.length, 'ids are unique');

  for (const item of checklist.items) {
    assert.ok(item.id.trim().length > 0, 'every check has an id');
    assert.ok(['program', 'self', 'self_and_qa'].includes(item.kind), `${item.id} has a known kind`);
    assert.equal(item.severity, 'must', `${item.id} must stay blocking`);
    assert.equal(item.locked, true, `${item.id} must stay locked`);
    assert.equal(item.selfCheck, true, `${item.id} must stay self-checked`);
    assert.ok(item.rule.trim().length > 0, `${item.id} has a rule`);
    // `auditChecklistProvenance` refuses to let a new block check block without provenance.
    assert.ok(item.source?.trim(), `${item.id} needs a source so the provenance audit keeps it blocking`);
    assert.doesNotMatch(item.rule, HOST_PATH, `${item.id} must not hard-code a host path`);
    assert.doesNotMatch(item.source ?? '', HOST_PATH, `${item.id} source must not leak a host path`);
  }

  for (const id of PRE_EXISTING_CHECKS) {
    assert.ok(checklist.items.some(item => item.id === id), `pre-existing check ${id} must survive PR-D2`);
  }

  const gate = checklist.items.find(item => item.id === 'gate_evidence_consumed')!;
  assert.equal(gate.kind, 'self_and_qa');
  assert.match(gate.source ?? '', /PR-D2/);
  for (const needle of ['gate-evidence.json', 'artifacts/gate-evidence.md', 'reviewChains', 'ticketEvidence',
    'escalations', 'orphans', 'ungatedJobs', 'distillSignals', 'DEGRADED: gate-evidence unavailable',
    'legacy_pack_without_gate_evidence']) {
    assert.ok(gate.rule.includes(needle), `gate_evidence_consumed must name ${needle}`);
  }
  assert.match(gate.rule, /不整段回流|不得整段复制/, 'the gate check must forbid copying the evidence body');

  const backflow = checklist.items.find(item => item.id === 'distill_backflow_grounded')!;
  assert.equal(backflow.kind, 'self_and_qa');
  assert.match(backflow.source ?? '', /PR-D2/);
  for (const needle of ['qa_rule', 'l1_check', 'solution_card', 'backlog', 'kind', 'layer', 'sourceRef',
    'docs/solutions/README.md', 'golden-baseline.md']) {
    assert.ok(backflow.rule.includes(needle), `distill_backflow_grounded must name ${needle}`);
  }
});

test('ROLE.md, QA.md and SKILL.md agree on both sources, the degradation markers and the no-backflow red line', async () => {
  const [roleText, qaText, skillText] = await Promise.all([
    readRoleFile('ROLE.md'),
    readRoleFile('QA.md'),
    readRoleFile('skills', 'role-distiller', 'SKILL.md'),
  ]);

  for (const [name, text] of [['ROLE.md', roleText], ['QA.md', qaText], ['SKILL.md', skillText]] as const) {
    assert.notEqual(text.charCodeAt(0), 0xfeff, `${name} must not start with a BOM`);
    for (const needle of GATE_SOURCE_PROSE) {
      assert.ok(text.includes(needle), `${name} must mention ${needle}`);
    }
    for (const needle of BACKFLOW_PROSE) {
      assert.ok(text.includes(needle), `${name} must mention ${needle}`);
    }
    // Both degradation markers must exist in every file, not just the gate one.
    assert.ok(text.includes('DEGRADED: trajectory-brief unavailable'), `${name} must keep the trajectory degradation rule`);
    // The no-backflow red line must be stated, not implied.
    assert.match(text, /不回流|不整段复制|不得整段复制/, `${name} must state the no-backflow red line`);
    assert.doesNotMatch(text, HOST_PATH, `${name} must not hard-code a host path`);
  }

  // Consumption order is explicit and stable: the trajectory first, the gate evidence second.
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText]] as const) {
    assert.match(text, /Skill-First/, `${name} must keep the Skill-First marker`);
    const trajectoryAt = text.indexOf('trajectory-brief.json');
    const gateAt = text.indexOf('gate-evidence.json');
    assert.ok(trajectoryAt >= 0 && gateAt >= 0, `${name} must name both evidence files`);
    assert.ok(trajectoryAt < gateAt, `${name} must read the trajectory source before the gate source`);
  }

  // The four sinks are named as a contract, not as prose decoration.
  for (const sink of ['qa_rule', 'l1_check', 'solution_card', 'backlog']) {
    assert.ok(roleText.includes(sink), `ROLE.md must name the backflow sink ${sink}`);
  }
  // The provenance shape the new role checks must carry.
  assert.match(roleText, /exemplar:<exemplarId>:<evidenceRef>/, 'ROLE.md must fix the check provenance shape');
  assert.match(roleText, /exemplar:<exemplarId>:<category>:<ref>/, 'ROLE.md must fix the backlog idempotency key shape');
  // The backlog entry must be runnable as-is.
  assert.match(skillText, /acp-service rsi backlog add/, 'SKILL.md must show the real enqueue command');
  assert.match(skillText, /--source-ref/, 'SKILL.md must show the idempotency flag');
  // The card frontmatter fields must match docs/solutions/README.md.
  for (const field of ['module', 'tags', 'problem_type', 'status', 'source', 'paths']) {
    assert.ok(skillText.includes(field), `SKILL.md must list the solution-card frontmatter field ${field}`);
  }
  // QA must gate on the gate source and on the four sinks rather than on "quality" in the abstract.
  assert.match(qaText, /不得伪造|凭空编造/, 'QA.md must forbid fabricating gate conclusions');
  assert.match(qaText, /≤ 3|不超过 3/, 'QA.md must cap the number of solution cards');
});

test('a role-distiller shaped solution card is accepted by compileKnowledgeIndex, and a card without source is refused', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-role-distiller-card-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs', 'solutions', 'rsi'), { recursive: true });
  await writeFile(join(root, 'docs', 'solutions', 'README.md'), '# ignored by the index\n');

  // Exactly the frontmatter SKILL.md tells the distiller to emit, sourced from a gate bounce.
  const card = [
    '---',
    'module: packages/service/src/rsi',
    'tags: [rsi, l1-gate, worktree, bounce]',
    'problem_type: governance',
    'status: active',
    `source: exemplar:${exemplarId}:job-42`,
    'paths:',
    '  - packages/service/src/rsi/',
    '---',
    '# CR 打回链必须转成 L1 硬检查，而不是写在提示词里',
    '现象：同一类越权改动在 R1 被打回、R2 又复发，因为约束只写在提示词里。',
    '',
    '根因：门禁信号没有落到可执行的检查项上。',
    '',
    '不可变约束：凡跨任务复发的打回必须落成 `checklist.json` 的 locked 硬检查条。',
    '',
    '验证方法：`node --import tsx --test test/role-distiller-dual-source.test.ts`。',
    '',
  ].join('\n');
  await writeFile(join(root, 'docs', 'solutions', 'rsi', 'cr-bounce-must-become-hard-check.md'), card);

  const index = await compileKnowledgeIndex(root);
  const entry = index.entries.find(candidate => candidate.filePath.endsWith('cr-bounce-must-become-hard-check.md'));
  assert.ok(entry, 'the compiled index must contain the drafted card');
  assert.equal(entry.kind, 'solution');
  assert.equal(entry.module, 'packages/service/src/rsi');
  assert.equal(entry.problem_type, 'governance');
  assert.equal(entry.status, 'active');
  assert.equal(entry.source, `exemplar:${exemplarId}:job-42`);
  assert.deepEqual(entry.tags, ['rsi', 'l1-gate', 'worktree', 'bounce']);
  assert.deepEqual(entry.paths, ['packages/service/src/rsi'], 'paths normalize to repo-relative prefixes');
  assert.match(entry.title, /CR 打回链/, 'the title comes from the first heading');
  assert.match(entry.summary, /R1 被打回、R2 又复发/, 'the summary carries the observed symptom paragraph');

  // Falsifiable: the same card without `source` is not a valid knowledge entry — the draft format is enforced,
  // so "write a card" cannot silently degrade into "write a markdown file".
  await writeFile(
    join(root, 'docs', 'solutions', 'rsi', 'no-source.md'),
    ['---', 'module: packages/service/src/rsi', 'tags: [x]', 'problem_type: regression', 'status: active', '---', '# 缺 source', ''].join('\n'),
  );
  await assert.rejects(compileKnowledgeIndex(root), /missing frontmatter "source"/);
});

test('a role-distiller shaped backlog row is accepted by backlogEntrySchema, stays out of the index and is idempotent', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-role-distiller-backlog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs', 'solutions'), { recursive: true });
  await writeFile(join(root, 'docs', 'solutions', 'README.md'), '# ignored by the index\n');

  const sourceRef = `exemplar:${exemplarId}:cr_bounce:job-42`;
  const first = await addBacklogEntry({
    repoRoot: root,
    title: '把 CR 打回链转成 checklist 硬检查条',
    source: `exemplar:${exemplarId}`,
    acceptance: '同类打回在下一轮由 locked 硬检查条拦住，而不是靠人工复述',
    kind: 'harden_check',
    layer: 'A2a',
    priority: 'P1',
    roleId: 'role-distiller',
    sourceRef,
    note: 'PR-D2 双源蒸馏回流',
    now: () => new Date('2026-12-07T12:00:00.000Z'),
  });
  assert.equal(first.created, true);
  assert.equal(first.entry.id, 'BL-001');
  assert.equal(backlogEntrySchema.safeParse(first.entry).success, true, 'the row must satisfy the strict backlog schema');
  assert.equal(first.entry.kind, 'harden_check');
  assert.equal(first.entry.layer, 'A2a');
  assert.equal(first.entry.priority, 'P1');
  assert.equal(first.entry.status, 'open');
  assert.equal(first.entry.sourceRef, sourceRef);
  assert.equal(first.entry.roleId, 'role-distiller');

  // Replaying the same gate signal must not multiply the row: that is what makes the backflow safe.
  const replay = await addBacklogEntry({
    repoRoot: root,
    title: '同一信号重复入列',
    source: `exemplar:${exemplarId}`,
    acceptance: '不应产生第二行',
    kind: 'harden_check',
    layer: 'A2a',
    priority: 'P1',
    roleId: 'role-distiller',
    sourceRef,
  });
  assert.equal(replay.created, false, 'the same sourceRef returns the stored row');
  assert.equal(replay.entry.id, first.entry.id);
  assert.equal((await loadBacklog(root)).length, 1, 'the backlog keeps exactly one row');

  // And the backlog row must never be recalled as an active constraint.
  const index = await compileKnowledgeIndex(root);
  assert.equal(index.entries.some(entry => entry.filePath.includes('backlog.jsonl')), false,
    'backlog rows stay out of the knowledge index');

  // The documented `kind` vocabulary the distiller is allowed to emit is a closed set.
  for (const kind of ['harden_check', 'fix', 'governance', 'proposal', 'feature']) {
    assert.equal(backlogEntrySchema.shape.kind.safeParse(kind).success, true, `${kind} must be an accepted backlog kind`);
  }
  assert.equal(backlogEntrySchema.shape.kind.safeParse('improvement').success, false,
    'a made-up kind must be rejected, not silently accepted');
  // The documented idempotency key shape is what the distiller writes; a typo'd key still parses as a string,
  // so the shape itself is pinned here as the contract the prose promises.
  assert.match(sourceRef, /^exemplar:[^:]+:[^:]+:[^:]+$/, 'the sourceRef shape is exemplar:<exemplarId>:<category>:<ref>');
});

test('the gate signals the package promises to consume map onto the four documented sinks', async () => {
  const roleText = await readRoleFile('ROLE.md');
  // Every machine signal PR-D1 emits must have a documented sink; a signal with no sink is a lost lesson.
  const signalToSink: Record<string, string> = {
    cr_bounce: 'qa_rule',
    ticket_must: 'l1_check',
    orphan_failure: 'solution_card',
    escalation_rejected: 'qa_rule',
    ungated_work: 'backlog',
    accepted_proposal: 'backlog',
  };
  for (const [signal, sink] of Object.entries(signalToSink)) {
    assert.ok(roleText.includes(signal), `ROLE.md must name the gate signal ${signal}`);
    assert.ok(roleText.includes(sink), `ROLE.md must name the sink ${sink} for ${signal}`);
  }
  // The gate summary baseline is what golden-baseline.md has to record.
  for (const field of ['totalJobs', 'gatedJobs', 'bounceCount', 'escalationCount', 'orphanJobs']) {
    assert.ok(roleText.includes(field), `ROLE.md must require the gate baseline field ${field}`);
  }
  // A single-source pack must be able to finish, degraded, without inventing gate facts.
  assert.match(roleText, /legacy_pack_without_gate_evidence/, 'the legacy-pack reason code must be documented');
  assert.match(roleText, /不得伪造门禁结论/, 'the no-fabrication rule must be explicit');
});
