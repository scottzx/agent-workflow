import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
    approvalKindLabel,
    isGovernanceProposalKind,
    proposalGroupLabel,
    proposalKindLabel,
    stageFilterLabel,
    stageLabel,
} from '../workbench-ui/src/glossary.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const uiSrcDir = join(repoRoot, 'packages/service/workbench-ui/src');
const glossaryDocPath = join(repoRoot, 'docs/glossary.md');

/** Deprecated abstract UI copy prohibited from creeping back into workbench-ui/src. */
const DEPRECATED_UI_TERMS = [
    '全部渠道',
    '过程请求',
    '规范提议',
    '交接提议',
    '程序检查',
    '晋升 Formal',
    '任务单',
] as const;

test('glossary helpers render plain-language stage, approval and governance labels', () => {
    assert.equal(stageLabel('trial', 'zh-CN'), '试跑版');
    assert.equal(stageLabel('formal', 'zh-CN'), '正式版');
    assert.equal(stageLabel(undefined, 'zh-CN'), '临时');
    assert.equal(stageFilterLabel('all', 'zh-CN'), '全部阶段');
    assert.equal(stageFilterLabel('all', 'en'), 'All stages');

    assert.equal(approvalKindLabel('process_request', 'zh-CN'), '执行求助');
    assert.equal(approvalKindLabel('handoff', 'zh-CN'), '交接申请');
    assert.equal(approvalKindLabel('proposal', 'zh-CN'), '建议与治理');

    assert.equal(isGovernanceProposalKind('promote_formal'), true);
    assert.equal(isGovernanceProposalKind('eval_change'), true);
    assert.equal(isGovernanceProposalKind('permission_escalation'), true);
    assert.equal(isGovernanceProposalKind('check'), false);
    assert.equal(isGovernanceProposalKind('role'), false);

    assert.equal(proposalGroupLabel('promote_formal', 'zh-CN'), '高危治理审批');
    assert.equal(proposalGroupLabel('check', 'zh-CN'), '规则改进建议');
    assert.equal(proposalKindLabel('promote_formal', 'zh-CN'), '升正式版');
    assert.equal(proposalKindLabel('check', 'zh-CN'), '脚本关口');
});

test('workbench-ui source contains none of the deprecated abstract legacy terms', async () => {
    const entries = await readdir(uiSrcDir, { withFileTypes: true });
    const sourceFiles = entries
        .filter(entry => entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name))
        .map(entry => entry.name)
        .sort();
    assert.ok(sourceFiles.length >= 10, 'expected workbench-ui source files');

    const violations: string[] = [];
    for (const file of sourceFiles) {
        const content = await readFile(join(uiSrcDir, file), 'utf8');
        const lines = content.split('\n');
        lines.forEach((line, index) => {
            // Skip pure comments so historical rationale notes do not false-positive.
            const trimmed = line.trim();
            if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
            for (const term of DEPRECATED_UI_TERMS) {
                if (line.includes(term)) {
                    violations.push(`${file}:${index + 1} contains deprecated term "${term}"`);
                }
            }
        });
    }
    assert.deepEqual(violations, [], violations.join('\n'));
});

test('docs/glossary.md defines the three-layer naming rules and key L1 terms', async () => {
    const doc = await readFile(glossaryDocPath, 'utf8');
    for (const requiredTerm of [
        '授权工单',
        '质检单',
        '试跑版',
        '正式版',
        '脚本关口',
        '人工关口',
        '执行求助',
        '待我确认',
        '流转规则',
        '收藏样板',
        '模板提炼器',
        '高危治理审批',
        '规则改进建议',
    ]) {
        assert.ok(doc.includes(requiredTerm), `docs/glossary.md must define "${requiredTerm}"`);
    }
});
