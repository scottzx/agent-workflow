/**
 * PR-D2: `role-distiller` upgrades from a single trajectory source to **two post-hoc evidence sources** —
 * the 1session trajectory brief ("how it was done") and the 1ACP gate evidence ("what bounced and why") —
 * and turns the gate signals into four grounded backflow sinks (role checks, solution cards, backlog rows,
 * golden-baseline traps).
 *
 * The anti-drift contract of this suite: NOTHING is restated from memory.
 *
 *   - The trajectory field vocabulary is derived from the REAL `trajectoryBriefPayloadSchema.shape`.
 *   - Every `(category, defaultTarget)` pair is derived from the REAL `GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET`
 *     and from a REAL `buildGateEvidencePacket(...)` fixture that emits all six categories.
 *   - The backlog `kind` vocabulary is the REAL `BACKLOG_KINDS`.
 *
 * So moving one landing in prose turns this suite red, and a field the documents invented cannot exist.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { trajectoryBriefPayloadSchema } from '../src/execution/exemplar.js';
import {
  buildGateEvidencePacket, formatGateEvidenceMarkdown,
  GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET, GATE_EVIDENCE_DISTILL_CATEGORIES, GATE_EVIDENCE_DISTILL_TARGETS,
  type GateEvidenceFacts,
} from '../src/execution/gate-evidence.js';
import type { LedgerAttempt, LedgerJobView } from '../src/execution/ledger.js';
import type { ProcessRequest } from '../src/execution/process-request.js';
import type { Ticket } from '../src/execution/ticket.js';
import { sanitizeTopologyEdge, type TopologyEdge } from '../src/execution/topology-telemetry.js';
import { addBacklogEntry, BACKLOG_KINDS, backlogEntrySchema, loadBacklog } from '../src/rsi/backlog.js';
import { loadChecklist } from '../src/rsi/checklist.js';
import { compileKnowledgeIndex } from '../src/rsi/compile.js';
import { roleSkillProfileSchema } from '../src/roles/skills.js';
import { projectRoleToWorktree, validateSkillFrontmatter } from '../src/roles/worktree-projection.js';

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

interface Docs {
  role: string;
  qa: string;
  skill: string;
}

async function readDocs(): Promise<Docs> {
  const [role, qa, skill] = await Promise.all([
    readRoleFile('ROLE.md'),
    readRoleFile('QA.md'),
    readRoleFile('skills', 'role-distiller', 'SKILL.md'),
  ]);
  return { role, qa, skill };
}

/**
 * Read the identifiers a document publishes on one marked line, e.g.
 * `- **核心必有字段**（…）：\`schemaVersion\`、\`view\`、…`.
 * Parsing starts after `）：` so the condition clause cannot leak words into the vocabulary.
 */
function markedIdentifiers(text: string, marker: string): string[] {
  const line = text.split('\n').find(candidate => candidate.includes(marker));
  assert.ok(line, `missing marker ${marker}`);
  const cut = line.indexOf('）：');
  assert.ok(cut >= 0, `marker ${marker} must close its condition with "）："`);
  return [...line.slice(cut + 2).matchAll(/`([^`]+)`/g)].map(match => match[1]!);
}

/** Every `| \`category\` | \`target\` |` row in a document, as the doc actually words it. */
function documentedGatePairs(text: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const match = /^\|\s*`([a-z0-9_]+)`\s*\|\s*`([a-z0-9_]+)`\s*\|/.exec(raw.trim());
    if (match) pairs.set(match[1]!, match[2]!);
  }
  return pairs;
}

function plain(text: string): string {
  return text.replaceAll('`', '');
}

// -------------------------------------------------------------------------------------------------
// Real gate-evidence fixture: every category must be provoked by the REAL projection, not by prose.
// -------------------------------------------------------------------------------------------------

const BASE = 1_796_000_000_000;
const SESSION_ID = 'session-d2aaaaaa-1111-2222-3333-444455556666';

function at(offset: number): string {
  return new Date(BASE + offset).toISOString();
}

function attemptView(input: {
  attemptId: string;
  jobId: string;
  status?: string;
  routingSlot?: string;
  resultSummary?: string;
  createdAt?: string;
}): LedgerAttempt {
  return {
    attemptId: input.attemptId,
    jobId: input.jobId,
    operation: 'submit',
    requestDigest: '0'.repeat(64),
    targetId: 'role:delivery',
    provider: 'resident_role',
    targetSnapshot: { targetId: 'role:delivery', provider: 'resident_role', roleId: 'delivery' },
    input: { prompt: 'fixture', ...(input.routingSlot ? { routingSlot: input.routingSlot } : {}) },
    backendRunRef: {
      provider: 'resident_role',
      remote: 'local',
      taskId: `task-${input.attemptId}`,
      sessionId: `session-child-${input.attemptId}`,
    },
    submissionStatus: 'accepted',
    executionStatus: (input.status ?? 'completed') as LedgerAttempt['executionStatus'],
    stale: false,
    createdAt: input.createdAt ?? at(0),
    updatedAt: at(5_000),
    ...(input.resultSummary
      ? {
        result: {
          attemptId: input.attemptId,
          resultSummary: input.resultSummary,
          resultAvailable: true,
          artifactLinks: [],
          resultArtifacts: [],
          observedAt: at(5_000),
        },
      }
      : {}),
  };
}

function jobView(input: {
  jobId: string;
  title?: string;
  status?: string;
  purpose?: string;
  traceId?: string;
  attempts?: LedgerAttempt[];
  createdAt?: string;
  updatedAt?: string;
}): LedgerJobView {
  const attempts = input.attempts ?? [attemptView({ attemptId: `${input.jobId}-att-1`, jobId: input.jobId, status: input.status })];
  const current = attempts.at(-1)!;
  return {
    sourceId: 'src-d2',
    jobId: input.jobId,
    ...(input.title ? { title: input.title } : {}),
    originSessionId: SESSION_ID,
    accessScopeRef: SESSION_ID,
    originKind: 'session',
    originRef: SESSION_ID,
    targetId: 'role:delivery',
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
    currentAttemptId: current.attemptId,
    executionStatus: (input.status ?? 'completed') as LedgerJobView['executionStatus'],
    inFlightAttemptIds: [],
    unresolvedAttemptIds: [],
    jobVersion: 2,
    createdAt: input.createdAt ?? at(0),
    updatedAt: input.updatedAt ?? at(10_000),
    provenance: 'native',
    attempts,
    children: [],
    ...(current.result ? { result: current.result } : {}),
    resultHistory: [],
    acceptanceHistory: [],
  };
}

function edgeView(input: { kind: TopologyEdge['kind']; fromJobId: string; toJobId: string; traceId: string }): TopologyEdge {
  return sanitizeTopologyEdge({
    edgeId: `${input.kind}:${input.fromJobId}:${input.toJobId}`,
    traceId: input.traceId,
    kind: input.kind,
    confidence: 'explicit',
    fromJobId: input.fromJobId,
    toJobId: input.toJobId,
    recordedAt: at(1_000),
  });
}

function ticketView(input: {
  jobId: string;
  status?: Ticket['status'];
  items?: Ticket['items'];
  proposals?: Ticket['proposals'];
}): Ticket {
  return {
    schemaVersion: 1,
    roleId: 'delivery',
    caseId: `case-${input.jobId}`,
    status: input.status ?? 'in_review',
    round: 2,
    items: input.items ?? [],
    proposals: input.proposals ?? [],
    history: [],
  };
}

function processRequestView(input: {
  requestId: string;
  jobId: string;
  escalation: boolean;
  outcome: 'approved' | 'rejected';
  note?: string;
}): ProcessRequest {
  const timestamp = at(0);
  return {
    requestId: input.requestId,
    jobId: input.jobId,
    attemptId: `${input.jobId}-att-1`,
    sessionId: `session-child-${input.jobId}-att-1`,
    kind: 'permission',
    ...(input.escalation ? { escalation: true } : {}),
    toolTitle: 'Bash',
    status: 'answered',
    createdAt: timestamp,
    deadlineAt: at(300_000),
    updatedAt: timestamp,
    answer: {
      clientRequestId: `req-${input.requestId}`,
      outcome: input.outcome,
      at: timestamp,
      ...(input.note ? { note: input.note } : {}),
      decidedBy: { kind: 'person' as const },
    },
  };
}

/** One packet that provokes all six distillation categories through the REAL projection. */
function buildAllCategoryPacket() {
  const work = jobView({ jobId: 'job-work', title: '交付双源蒸馏', traceId: 'job-work', createdAt: at(0), updatedAt: at(60_000) });
  const reviewOne = jobView({
    jobId: 'job-review-r1',
    title: 'R1 审查',
    purpose: 'review the delivery',
    traceId: 'job-work',
    createdAt: at(20_000),
    updatedAt: at(25_000),
    attempts: [attemptView({
      attemptId: 'job-review-r1-att-1',
      jobId: 'job-review-r1',
      routingSlot: 'reviewer',
      resultSummary: 'VERDICT: CHANGES_REQUESTED',
    })],
  });
  const reviewTwo = jobView({
    jobId: 'job-review-r2',
    title: 'R2 复审',
    purpose: 'review the delivery',
    traceId: 'job-work',
    createdAt: at(30_000),
    updatedAt: at(35_000),
    attempts: [attemptView({
      attemptId: 'job-review-r2-att-1',
      jobId: 'job-review-r2',
      routingSlot: 'reviewer',
      resultSummary: 'VERDICT: PASS',
    })],
  });
  const ticketJob = jobView({ jobId: 'job-ticket', title: '任务单任务', createdAt: at(5_000), updatedAt: at(50_000) });
  const governanceJob = jobView({ jobId: 'job-governance', title: '治理提案任务', createdAt: at(6_000), updatedAt: at(48_000) });
  const escalationJob = jobView({ jobId: 'job-escalation', title: '提权任务', createdAt: at(7_000), updatedAt: at(46_000) });
  const orphan = jobView({ jobId: 'job-orphan', title: '失败孤儿', status: 'failed', createdAt: at(8_000), updatedAt: at(44_000) });
  const ungated = jobView({ jobId: 'job-ungated', title: '无门禁工作', createdAt: at(9_000), updatedAt: at(42_000) });

  const facts: GateEvidenceFacts = {
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs: [work, reviewOne, reviewTwo, ticketJob, governanceJob, escalationJob, orphan, ungated],
    edges: [
      edgeView({ kind: 'review_of', fromJobId: 'job-work', toJobId: 'job-review-r1', traceId: 'job-work' }),
      edgeView({ kind: 'review_of', fromJobId: 'job-work', toJobId: 'job-review-r2', traceId: 'job-work' }),
    ],
    tickets: {
      'job-ticket': ticketView({
        jobId: 'job-ticket',
        status: 'stopped',
        items: [
          {
            id: 'Q1-1',
            source: 'qa',
            raisedInRound: 1,
            severity: 'must',
            where: 'README',
            problem: '缺失回滚说明',
            suggestion: '补 3 行回滚步骤',
            state: 'open',
            log: [],
          },
        ],
      }),
      'job-governance': ticketView({
        jobId: 'job-governance',
        status: 'closed',
        proposals: [
          { id: 'R1-1', kind: 'qa', text: '把回滚步骤加入模板', raisedInRound: 1, state: 'accepted' },
        ],
      }),
    },
    processRequests: [
      processRequestView({ requestId: 'req-1', jobId: 'job-escalation', escalation: true, outcome: 'rejected', note: '不允许改沙箱' }),
    ],
    trajectoryDelegations: [{ tool: 'a2a_dispatch', method: 'a2a.submit', jobId: 'job-work', turn: 1, eventIndex: 2 }],
    collectedAt: '2026-12-07T00:00:00.000Z',
  };
  return buildGateEvidencePacket(facts);
}

// -------------------------------------------------------------------------------------------------
// Package shape
// -------------------------------------------------------------------------------------------------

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
  // `defaultWorkflowId` is a REAL optional field of the schema, and the package documents it as such.
  assert.equal(roleSkillProfileSchema.safeParse({ ...profile, defaultWorkflowId: 'pr-delivery' }).success, true);
  assert.equal(roleSkillProfileSchema.safeParse({ ...profile, defaultWorkflowId: '../escape' }).success, false);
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
    assert.equal(item.selfCheck, true, `${item.id} must be self-checked`);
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
    'legacy_pack_without_gate_evidence', '0o444', 'collectedAt', 'truncatedJobs', 'trajectoryJoin']) {
    assert.ok(gate.rule.includes(needle), `gate_evidence_consumed must name ${needle}`);
  }
  // S6: consuming the frozen evidence is READ-ONLY and never lifts the permission bits.
  assert.match(gate.rule, /不修改也不解除其 0o444 只读属性/, 'the gate check must forbid modifying or unsetting 0o444');
  assert.match(gate.rule, /不整段回流|不得整段复制/, 'the gate check must forbid copying the evidence body');

  const backflow = checklist.items.find(item => item.id === 'distill_backflow_grounded')!;
  assert.equal(backflow.kind, 'self_and_qa');
  assert.match(backflow.source ?? '', /PR-D2/);
  for (const needle of ['qa_rule', 'l1_check', 'solution_card', 'backlog', 'kind', 'layer', 'sourceRef',
    'docs/solutions/README.md', 'golden-baseline.md']) {
    assert.ok(backflow.rule.includes(needle), `distill_backflow_grounded must name ${needle}`);
  }
  // S1: the backlog kind vocabulary is the whole real tuple, not a five-value subset.
  for (const kind of BACKLOG_KINDS) {
    assert.ok(backflow.rule.includes(kind), `distill_backflow_grounded must list the real backlog kind ${kind}`);
  }
  // S7: a backlog row is not runnable unless its dependency field is demanded too.
  assert.ok(backflow.rule.includes('dependencies'), 'the backflow check must require the backlog dependencies field');
  // S4: one directory, one fallback README, never an empty directory.
  assert.ok(backflow.rule.includes('solution-cards-draft/README.md'), 'the no-card fallback must name the README');
  assert.ok(backflow.rule.includes('无需新增经验卡'), 'the no-card fallback must be the documented sentence');
  assert.match(backflow.rule, /不留空目录/, 'the no-card fallback must forbid leaving an empty directory');
  // S5: five required frontmatter fields, `paths` optional.
  assert.ok(plain(backflow.rule).includes('paths 可选（省略时按 module 匹配，建议提供）'),
    'the card paths field must be documented as optional');
  // M2: the single-source degradation exemption is part of the backflow contract.
  for (const needle of ['本轮无门禁反回归用例（门禁源不可用）', '本轮门禁零打回，反回归用例基于轨迹陷阱补充或标明无',
    'DEGRADED: gate-evidence unavailable', 'legacy_pack_without_gate_evidence']) {
    assert.ok(backflow.rule.includes(needle), `distill_backflow_grounded must carry the degradation rule: ${needle}`);
  }
});

// -------------------------------------------------------------------------------------------------
// Prose agreement
// -------------------------------------------------------------------------------------------------

test('ROLE.md, QA.md and SKILL.md agree on both sources, the degradation markers and the no-backflow red line', async () => {
  const { role: roleText, qa: qaText, skill: skillText } = await readDocs();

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
  for (const sink of GATE_EVIDENCE_DISTILL_TARGETS) {
    assert.ok(roleText.includes(sink), `ROLE.md must name the real backflow sink ${sink}`);
  }
  // The provenance shape the new role checks must carry.
  assert.match(roleText, /exemplar:<exemplarId>:<evidenceRef>/, 'ROLE.md must fix the check provenance shape');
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

  // The documented `kind` vocabulary the distiller is allowed to emit is the REAL closed enum.
  for (const kind of BACKLOG_KINDS) {
    assert.equal(backlogEntrySchema.shape.kind.safeParse(kind).success, true, `${kind} must be an accepted backlog kind`);
  }
  assert.equal(backlogEntrySchema.shape.kind.safeParse('improvement').success, false,
    'a made-up kind must be rejected, not silently accepted');
  assert.match(sourceRef, /^exemplar:[^:]+:[^:]+:[^:]+$/, 'the sourceRef shape is exemplar:<exemplarId>:<category>:<ref>');
});

// -------------------------------------------------------------------------------------------------
// M1 — trajectory schema ↔ role documents
// -------------------------------------------------------------------------------------------------

test('the trajectory fields the documents name are exactly the real trajectoryBriefPayloadSchema keys', async () => {
  const { role: roleText, skill: skillText } = await readDocs();
  const shape = trajectoryBriefPayloadSchema.shape;
  const requiredKeys = Object.entries(shape)
    .filter(([, field]) => !field.isOptional())
    .map(([key]) => key)
    .sort();
  const optionalKeys = Object.entries(shape)
    .filter(([, field]) => field.isOptional())
    .map(([key]) => key)
    .sort();

  // `goal` is the one optional CORE field; the five ledgers are the optional EXTENSION ledgers.
  assert.ok(optionalKeys.includes('goal'), 'the real schema keeps goal optional');
  assert.deepEqual(optionalKeys.filter(key => key !== 'goal').sort(),
    ['commits', 'delegations', 'messages', 'steps', 'todos'],
    'the optional extension ledgers are exactly the PR-D1 whitelist');

  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText]] as const) {
    const core = markedIdentifiers(text, '**核心必有字段**').sort();
    const extensions = markedIdentifiers(text, '**可选扩展台账**').sort();
    // Any invented field makes this red; any missing required field makes this red.
    assert.deepEqual(core, requiredKeys, `${name} core fields must equal the schema's required keys`);
    assert.deepEqual(extensions, optionalKeys.filter(key => key !== 'goal'), `${name} extension ledgers must equal the schema's optional ledgers`);
    assert.ok(text.includes('goal'), `${name} must mention the optional goal field`);
    // View values are the real enum.
    assert.equal(shape.view.safeParse('brief').success, true);
    assert.equal(shape.view.safeParse('full').success, true);
    assert.equal(shape.view.safeParse('summary').success, false);
  }
});

// -------------------------------------------------------------------------------------------------
// M2 — single-source degradation exemption, in all four authorized documents
// -------------------------------------------------------------------------------------------------

test('all four documents carry the gate-unavailable single-source degradation exemption', async () => {
  const { role: roleText, qa: qaText, skill: skillText } = await readDocs();
  const checklist = await loadChecklist(roleDir);
  const backflowRule = checklist.items.find(item => item.id === 'distill_backflow_grounded')!.rule;

  const corpora: Array<[string, string]> = [
    ['ROLE.md', roleText],
    ['QA.md', qaText],
    ['SKILL.md', skillText],
    ['checklist.json#distill_backflow_grounded', backflowRule],
  ];
  for (const [name, text] of corpora) {
    const normalized = plain(text).replace(/\s+/g, ' ');
    assert.ok(normalized.includes('DEGRADED: gate-evidence unavailable'), `${name} must mark the degraded gate source`);
    assert.ok(normalized.includes('legacy_pack_without_gate_evidence'), `${name} must name the legacy-pack reason code`);
    assert.ok(normalized.includes('本轮无门禁反回归用例（门禁源不可用）'), `${name} must state the no-gate-trap fallback`);
    assert.ok(normalized.includes('本轮门禁零打回，反回归用例基于轨迹陷阱补充或标明无'), `${name} must state the zero-bounce fallback`);
    assert.ok(normalized.includes('gateEvidence.status === "captured"'), `${name} must gate the strict baseline on captured`);
    for (const counter of ['totalJobs', 'gatedJobs', 'bounceCount', 'escalationCount', 'orphanJobs']) {
      assert.ok(normalized.includes(counter), `${name} must name the gate baseline counter ${counter}`);
    }
    assert.match(normalized, /不得伪造|绝不捏造|没有.*凭空/, `${name} must forbid inventing gate facts`);
  }

  // A degraded pack is allowed to finish: the exemption is explicit, not an error state.
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText]] as const) {
    assert.match(plain(text), /单源降级豁免/, `${name} must name the single-source exemption`);
    assert.match(plain(text), /只记录轨迹观测成本/, `${name} must limit a degraded baseline to trajectory cost`);
  }
});

// -------------------------------------------------------------------------------------------------
// M3 / M4 — real producer output ↔ documented field names, categories and default targets
// -------------------------------------------------------------------------------------------------

test('the real gate packet emits all six categories and every documented category→target pair matches the code table', async () => {
  const packet = buildAllCategoryPacket();

  // The fixture must actually provoke every real category through the projection, not through prose.
  const categories = [...new Set(packet.distillSignals.map(signal => signal.category))].sort();
  assert.deepEqual(categories, [...GATE_EVIDENCE_DISTILL_CATEGORIES].sort(),
    'the fixture must emit every real distillation category');
  for (const signal of packet.distillSignals) {
    assert.equal(signal.suggestedTarget, GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET[signal.category],
      `${signal.category} must carry the code table's default target`);
    assert.ok((GATE_EVIDENCE_DISTILL_TARGETS as readonly string[]).includes(signal.suggestedTarget),
      `${signal.suggestedTarget} must be a published target`);
  }

  // The human-readable rendering is exported and agrees with the same pairs.
  const markdown = formatGateEvidenceMarkdown(packet);
  for (const category of GATE_EVIDENCE_DISTILL_CATEGORIES) {
    const target = GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET[category];
    assert.ok(markdown.includes(`${category} → ${target}`), `the rendered gate markdown must state ${category} → ${target}`);
  }

  // Every top-level field and every summary key of the REAL packet must be named by the consumers.
  const { role: roleText, qa: qaText, skill: skillText } = await readDocs();
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText], ['QA.md', qaText]] as const) {
    for (const key of Object.keys(packet)) {
      assert.ok(text.includes(key), `${name} must name the real gate packet field ${key}`);
    }
    for (const key of Object.keys(packet.summary)) {
      assert.ok(text.includes(key), `${name} must name the real gate summary key ${key}`);
    }
  }

  // The documented tables must reproduce the code table EXACTLY — one wrong landing turns this red.
  const expectedPairs = Object.entries(GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET).sort();
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText], ['QA.md', qaText]] as const) {
    const pairs = documentedGatePairs(text);
    assert.deepEqual([...pairs.entries()].sort(), expectedPairs,
      `${name} category→target table must match GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET exactly`);
  }
});

// -------------------------------------------------------------------------------------------------
// S1 / S9 — vocabulary is the real closed set, and sourceRef categories cannot be invented
// -------------------------------------------------------------------------------------------------

test('the documented backlog kind vocabulary and sourceRef category set are the real closed sets', async () => {
  const { role: roleText, qa: qaText, skill: skillText } = await readDocs();
  const checklist = await loadChecklist(roleDir);
  const backflowRule = checklist.items.find(item => item.id === 'distill_backflow_grounded')!.rule;

  const expectedKinds = [...BACKLOG_KINDS].sort();
  for (const [name, text] of [['ROLE.md', roleText], ['QA.md', qaText], ['SKILL.md', skillText]] as const) {
    const documented = markedIdentifiers(text, '**建议落点类别**').sort();
    assert.deepEqual(documented, expectedKinds, `${name} must publish exactly BACKLOG_KINDS`);
    const normalized = plain(text);
    assert.ok(normalized.includes('A1/A3'), `${name} must show the composable layer example A1/A3`);
    assert.ok(normalized.includes('A2a') && normalized.includes('A5'), `${name} must keep the A2a / A5 layer examples`);
  }
  for (const kind of BACKLOG_KINDS) {
    assert.ok(backflowRule.includes(kind), `checklist backflow rule must list the real kind ${kind}`);
  }
  for (const fake of ['chore', 'bugfix', 'security']) {
    assert.equal(backflowRule.includes(fake), false, `checklist backflow rule must not invent the kind ${fake}`);
  }
  assert.ok(plain(backflowRule).includes('A1/A3'), 'checklist backflow rule must show the composable layer example');

  // S9: `<category>` in `sourceRef` is a closed vocabulary: the six gate categories + two trajectory ones.
  const expectedCategories = [...GATE_EVIDENCE_DISTILL_CATEGORIES, 'trajectory_pitfall', 'env_gap'].sort();
  assert.deepEqual(expectedCategories.filter(value => value === 'trajectory_pitfall' || value === 'env_gap'),
    ['env_gap', 'trajectory_pitfall'], 'the trajectory-side categories are the documented pair');
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText]] as const) {
    const documented = markedIdentifiers(text, '**sourceRef 的 <category> 闭集**').sort();
    assert.deepEqual(documented, expectedCategories,
      `${name} must close the sourceRef category set to the real gate categories plus the two trajectory categories`);
  }
  for (const category of expectedCategories) {
    assert.ok(backflowRule.includes(category), `checklist backflow rule must list the sourceRef category ${category}`);
  }
});

// -------------------------------------------------------------------------------------------------
// S4 / S5 / S8 / S10 — one card directory, optional paths, defaultWorkflowId, aligned baseline details
// -------------------------------------------------------------------------------------------------

test('the four documents agree on solution-cards-draft coverage, optional paths and defaultWorkflowId', async () => {
  const { role: roleText, qa: qaText, skill: skillText } = await readDocs();
  const checklist = await loadChecklist(roleDir);
  const backflowRule = checklist.items.find(item => item.id === 'distill_backflow_grounded')!.rule;
  const corpora: Array<[string, string]> = [
    ['ROLE.md', roleText],
    ['QA.md', qaText],
    ['SKILL.md', skillText],
    ['checklist.json#distill_backflow_grounded', backflowRule],
  ];

  for (const [name, text] of corpora) {
    const normalized = plain(text);
    // S4: one directory contract, never the old single-file spelling.
    assert.ok(normalized.includes('solution-cards-draft/'), `${name} must name the solution-cards-draft/ directory`);
    assert.equal(normalized.includes('solution-card-draft.md'), false,
      `${name} must not keep the obsolete single-file solution-card-draft.md spelling`);
    assert.ok(normalized.includes('无需新增经验卡'), `${name} must keep the no-card sentence`);
    assert.ok(normalized.includes('solution-cards-draft/README.md'), `${name} must put the no-card note in the README or delivery note`);
    // S5: five required frontmatter fields, `paths` optional (module match when omitted).
    assert.ok(normalized.includes('module / tags / problem_type / status: active / source 五项必填'),
      `${name} must declare the five required card fields`);
    assert.ok(normalized.includes('paths 可选（省略时按 module 匹配，建议提供）'),
      `${name} must declare paths optional and module-matched`);
  }

  // S8: `defaultWorkflowId` is a real optional profile field and both prose files say so.
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText]] as const) {
    assert.ok(text.includes('defaultWorkflowId'), `${name} must document the optional defaultWorkflowId field`);
    assert.match(plain(text), /roleId.*lifecycle|lifecycle.*roleId/, `${name} must keep the forbidden-field warning`);
  }

  // S10: both baselines cap the verifiable hits at six.
  for (const [name, text] of [['ROLE.md', roleText], ['SKILL.md', skillText]] as const) {
    assert.ok(plain(text).includes('6 条以内可核验命中项'), `${name} must cap golden-baseline hits at six`);
  }
  // S10: SKILL.md carries the solution-card degradation exemption as well.
  assert.match(plain(skillText), /门禁源不可用.*无需新增经验卡|无需新增经验卡.*门禁源不可用/,
    'SKILL.md must link the gate-unavailable exemption to the no-card fallback');
});
