import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  PmService,
  atomicWriteFile,
  commentFrontmatterSchema,
  issueFrontmatterSchema,
  newCommentId,
  newIssueId,
  newPrId,
  parseFrontmatter,
  prFrontmatterSchema,
  renderCommentMarkdown,
  renderIssueMarkdown,
  renderPrMarkdown,
  runPmCli,
  stringifyFrontmatter,
} from '../src/index.js';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-pm-md-')));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('markdown, frontmatter, atomic writes, and ULIDs', () => {
  it('writes files atomically without leaving temp files behind', () => {
    const target = path.join(tmpRoot, 'nested', 'ISSUE.md');
    atomicWriteFile(target, 'first version\n');
    atomicWriteFile(target, 'second version\n');
    assert.equal(readFileSync(target, 'utf8'), 'second version\n');
    const files = readdirSync(path.dirname(target));
    assert.deepEqual(files, ['ISSUE.md']);
  });

  it('round-trips ISSUE.md, PR.md (all 3 kinds + labels), and comment frontmatter losslessly', () => {
    const issueFm = issueFrontmatterSchema.parse({
      schemaVersion: 1,
      type: 'issue',
      id: newIssueId(1735135200000),
      scopeRoot: '/workspace/monorepo',
      number: 1,
      title: '完成 OAuth2 登录: "yes" #p1',
      kind: 'requirement',
      state: 'open',
      labels: ['auth', 'true', '123', 'needs:review'],
      parentIssueId: null,
      links: [
        { toId: newIssueId(1735135200001), relation: 'sub_issue' },
        { toId: newIssueId(1735135200002), relation: 'depends_on' },
      ],
      acceptanceCriteria: ['前端登录页联调通过', 'JWT RS256 单测全绿'],
      authorKind: 'person',
      authorId: 'scott',
      externalRef: { provider: 'plane', key: 'AUTH-12' },
      createdAt: '2026-12-25T14:00:00.000Z',
      updatedAt: '2026-12-25T14:00:00.000Z',
      closedAt: null,
      closedByPrId: null,
    });

    const issueMd = renderIssueMarkdown(issueFm, '## 背景\n\nOAuth2 升级。');
    const parsedIssue = parseFrontmatter(issueMd);
    assert.deepEqual(issueFrontmatterSchema.parse(parsedIssue.frontmatter), issueFm);
    assert.equal(parsedIssue.body.trim(), '## 背景\n\nOAuth2 升级。');

    const prFm = prFrontmatterSchema.parse({
      schemaVersion: 1,
      type: 'pr',
      id: newPrId(1735135200010),
      scopeRoot: '/workspace/monorepo/backend',
      number: 1,
      revision: 2,
      title: '交付架构宣讲 PPT 初稿',
      kind: 'artifacts',
      state: 'open',
      labels: ['needsHumanDecision'],
      todoId: 'todo-5',
      originSessionId: 'session-pm-backend',
      jobId: 'job_01',
      attemptId: 'att_01',
      linkedIssues: [
        { issueId: issueFm.id, relation: 'closes' },
      ],
      payload: {
        artifacts: {
          files: [
            {
              path: 'outputs/arch-deck-v1.pptx',
              sha256: '6fde7ce70123456789abcdef0123456789abcdef0123456789abcdef5431763a',
              sizeBytes: 182730,
              mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            },
          ],
        },
      },
      deliveryDigest: 'a'.repeat(64),
      summary: '已完成 18 页初稿与流程图导出。',
      keyChanges: ['新增四层架构示意图'],
      verification: ['PDF 逐页渲染无溢出'],
      openQuestions: ['确认配色终版'],
      authorKind: 'agent',
      authorId: 'session-worker-07',
      externalRef: null,
      createdAt: '2026-12-25T14:25:00.000Z',
      updatedAt: '2026-12-25T14:30:00.000Z',
      mergedAt: null,
      mergedBy: null,
    });

    const prMd = renderPrMarkdown(prFm);
    const parsedPr = parseFrontmatter(prMd);
    assert.deepEqual(prFrontmatterSchema.parse(parsedPr.frontmatter), prFm);
    assert.ok(parsedPr.body.includes('## 精炼交付结论'));
    assert.ok(parsedPr.body.includes('## 关键变更'));
    assert.ok(parsedPr.body.includes('## 验证结果'));
    assert.ok(parsedPr.body.includes('## 待确认问题'));

    const cmtFm = commentFrontmatterSchema.parse({
      schemaVersion: 1,
      type: 'comment',
      id: newCommentId(1735135200020),
      targetType: 'pr',
      targetId: prFm.id,
      scopeRoot: prFm.scopeRoot,
      seq: 1,
      authorKind: 'agent',
      authorId: 'session-pm-root',
      verdict: 'comment',
      summary: 'TTL 先按 7 天配置。',
      refs: ['backend!1', issueFm.id],
      sourcePrId: null,
      createdAt: '2026-12-25T14:30:00.000Z',
    });
    const cmtMd = renderCommentMarkdown(cmtFm, '同意当前端点契约。');
    const parsedCmt = parseFrontmatter(cmtMd);
    assert.deepEqual(commentFrontmatterSchema.parse(parsedCmt.frontmatter), cmtFm);
    assert.equal(parsedCmt.body.trim(), '同意当前端点契约。');
  });

  it('rejects malformed YAML frontmatter', () => {
    assert.throws(() => parseFrontmatter('no frontmatter here'));
    assert.throws(() => parseFrontmatter('---\nfoo: bar\nno closing delimiter'));
    assert.throws(() => parseFrontmatter('---\nfoo:\n\t- bar\n---\n'));
    assert.throws(() => parseFrontmatter('---\nfoo: *alias\n---\n'));
  });

  it('handles special quoted keys/values in sequences without misparsing', () => {
    const data = {
      items: ['error: failed', 'null', 'true', '42', 'plain'],
      note: 'line1\nline2',
      emptyArr: [],
      emptyObj: {},
    };
    const md = stringifyFrontmatter(data, 'body');
    const parsed = parseFrontmatter(md);
    assert.deepEqual(parsed.frontmatter, data);
  });

  it('stores each comment in an independent numbered file and generates monotonic ULIDs', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      ids.add(newIssueId(1735135200000));
    }
    assert.equal(ids.size, 20);
    for (const id of ids) {
      assert.match(id, /^iss_[0-9a-hjkmnp-tv-z]{26}$/);
    }

    const repo = path.join(tmpRoot, 'repo');
    mkdirSync(repo, { recursive: true });
    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo' });
      const actor = { roleKind: 'interactive' as const, actorKind: 'person' as const, actorId: 'scott', cwd: repo };
      const issue = service.executeIssue({ action: 'create', cwd: repo, title: 'Concurrent comments' }, actor) as { issueId: string; filePath: string };
      service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: 'First reply' }, actor);
      service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: 'Second reply' }, { ...actor, actorKind: 'agent', actorId: 'worker-01' });

      const commentsDir = path.join(path.dirname(issue.filePath), 'comments');
      const files = readdirSync(commentsDir).sort();
      assert.equal(files.length, 2);
      assert.match(files[0]!, /^0001-\d{8}T\d{6}Z-scott\.md$/);
      assert.match(files[1]!, /^0002-\d{8}T\d{6}Z-agent-worker-01\.md$/);
    } finally {
      service.close();
    }
  });

  it('supports standalone CLI core end-to-end with --db/--cwd/--json', async () => {
    const repo = path.join(tmpRoot, 'cli-repo');
    const dbPath = path.join(tmpRoot, 'state', 'pm-index.sqlite');
    mkdirSync(repo, { recursive: true });

    const run = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runPmCli([...args, '--db', dbPath, '--cwd', repo, '--json'], {
        stdout: l => stdout.push(l),
        stderr: l => stderr.push(l),
        cwd: repo,
      });
      return { code, out: stdout.join('\n'), err: stderr.join('\n') };
    };

    const reg = await run(['scope', 'register', repo, '--label', 'cli-repo']);
    assert.equal(reg.code, 0, reg.err);
    assert.equal(JSON.parse(reg.out).label, 'cli-repo');

    const created = await run(['issue', 'create', '--title', 'CLI Issue', '--kind', 'task', '--labels', 'p1,cli']);
    assert.equal(created.code, 0, created.err);
    const createdObj = JSON.parse(created.out);
    assert.equal(createdObj.shortRef, '#1');
    assert.ok(existsSync(createdObj.filePath));

    const pr = await run([
      'pr', 'open',
      '--kind', 'report',
      '--title', 'CLI Report',
      '--summary', 'Report ready.',
      '--closes', '#1',
    ]);
    assert.equal(pr.code, 0, pr.err);
    assert.equal(JSON.parse(pr.out).shortRef, '!1');

    const reidx = await run(['reindex']);
    assert.equal(reidx.code, 0, reidx.err);
    assert.equal(JSON.parse(reidx.out).scopesScanned, 1);

    const listed = await run(['issue', 'list', '--scope-mode', 'subtree']);
    assert.equal(listed.code, 0, listed.err);
    assert.equal(JSON.parse(listed.out).total, 1);
  });
});
