/**
 * `acp-service task …` — offline authoring/validation for Stage-1 atomic task packages.
 *
 * Two subcommands, both fully offline (no gateway, no agent, no model):
 *
 * - `schema [--json]` prints the AUTHORITATIVE JSON Schema of `task.json` (`atomicTaskSpecSchema`) and
 *   of the worker receipt (`atomicTaskReceiptSchema`) together with a minimal legal example of each.
 *   This is the single source the skill points at, so a role author never has to infer the shape.
 * - `validate <projectRoot> [<atomicTaskId>] | <taskDir> [--json]` runs the EXACT loader the gateway
 *   runs before dispatch (`loadAtomicTaskSpec`), so a package that validates here is the same package
 *   that will be accepted at `execution_submit`. It exits 0 on a valid package (printing id/version/
 *   digest/taskDir and the gate summary) and exits 1 on an invalid one (a clean field-level error, no
 *   uncaught stack).
 */
import path from 'node:path';
import { statSync } from 'node:fs';
import { z } from 'zod';
import {
  ATOMIC_TASK_ID_PATTERN, atomicTaskReceiptDocumentSchema, atomicTaskSpecDocumentSchema, loadAtomicTaskSpec,
} from '../src/execution/atomic-task.js';

function usage(bin: string): string {
  return `用法: ${bin} task <子命令>

  schema [--json]                          输出 task.json 与 atomicTaskReceipt 的权威 Schema 及最小合法样例
  validate <projectRoot> <atomicTaskId>    校验 <projectRoot>/.1agents/tasks/<atomicTaskId>/task.json
  validate <taskDir>                       校验一个含 task.json 的任务包目录（自动推导 projectRoot 与 id）

选项:
  --json                                   以纯 JSON 输出（便于脚本/工具消费）
  -h, --help                               显示本帮助

原子任务包（Stage 1）位于 <projectRoot>/.1agents/tasks/<atomicTaskId>/task.json，
另含 SKILL.md 与可选 rubric 文件。此处校验与网关派单前的校验完全一致。
input.readOnlyPaths 允许调用方为任务追加只读主机路径（仅 ro，realpath + 敏感路径黑名单）。
`;
}

/** A minimal legal `task.json` example: only the strict-required fields, plus one gate. */
const TASK_EXAMPLE = {
  schemaVersion: 1,
  kind: 'atomic_task',
  id: 'deck-polish',
  version: '1.0.0',
  title: 'Deck polish',
  summary: 'Polish one deck to the shared rubric.',
  skillPath: 'SKILL.md',
  inputs: [{ name: 'deck', path: 'deck.pdf', required: true, description: '待打磨的演示文稿' }],
  outputs: [{ name: 'article', path: 'articles/{{slug}}.md' }],
  gates: { script: { runner: 'node scripts/check.mjs {{article_path}}', required: true } },
  suggestedNextSteps: [
    { taskId: 'deck-visual-audit', when: '当版式检查未通过时', inputsHint: ['deck.pdf'] },
  ],
} as const;

/** A minimal legal receipt example (the shape a worker writes back). */
const RECEIPT_EXAMPLE = {
  schemaVersion: 1,
  atomicTaskId: 'deck-polish',
  ok: true,
  checks: [{ id: 'layout', ok: true, detail: 'grid verified' }],
} as const;

function printSchema(asJson: boolean): void {
  // Serialize the pre-transform DOCUMENT schemas: `task.json` and the receipt both carry a `.transform`
  // / `.superRefine` on their runtime validator, which JSON Schema cannot represent. The document
  // schemas are the exact `.strict()` field contract an author writes against. `io: 'input'` keeps
  // defaulted fields (`skillPath`, `afterGate`) OUT of `required`, since an author may omit them.
  const taskSchema = z.toJSONSchema(atomicTaskSpecDocumentSchema, { io: 'input' });
  const receiptSchema = z.toJSONSchema(atomicTaskReceiptDocumentSchema, { io: 'input' });
  const constraints = {
    idMustEqualDirectoryName: 'task.json 的 id 必须与目录名 <atomicTaskId> 完全一致。',
    suggestedNextSteps: 'suggestedNextSteps 与旧别名 nextSteps 二选一，不能同时出现（最多 3 条）。',
  };
  const payload = { taskSchema, receiptSchema, examples: { task: TASK_EXAMPLE, receipt: RECEIPT_EXAMPLE }, constraints };
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log('# task.json 权威 Schema（Stage 1 原子任务，.strict() 字段约束）\n');
  console.log(JSON.stringify(taskSchema, null, 2));
  console.log('\n# 最小合法 task.json 样例\n');
  console.log(JSON.stringify(TASK_EXAMPLE, null, 2));
  console.log('\n# atomicTaskReceipt 权威 Schema（worker 结构化回执）\n');
  console.log(JSON.stringify(receiptSchema, null, 2));
  console.log('\n# 最小合法回执样例\n');
  console.log(JSON.stringify(RECEIPT_EXAMPLE, null, 2));
  console.log('\n# 运行期约束（Schema 无法表达，网关与 `task validate` 都强制）\n');
  console.log(`- task.json 的 id 必须等于目录名：<root>/.1agents/tasks/<id>/task.json。`);
  console.log(`- suggestedNextSteps 与旧别名 nextSteps 二选一，不能同时出现（最多 3 条）。`);
  console.log('\n提示：gates.script.runner 声明且其引用的本地脚本在派单时已存在，网关会在任务 completed 时实测该脚本并以实测结果签发权威回执；脚本字节被冻结，轮次内被改动即 fail-closed。');
}

/** Split a package directory into the `projectRoot` + `atomicTaskId` pair `loadAtomicTaskSpec` expects. */
function resolveValidateTarget(dir: string, id?: string): { projectRoot: string; atomicTaskId: string } {
  if (id !== undefined) return { projectRoot: dir, atomicTaskId: id };
  // Only `<taskDir>` form: it must contain a `task.json` and sit at `<root>/.1agents/tasks/<id>`.
  const resolved = path.resolve(dir);
  let isDirectory = false;
  try { isDirectory = statSync(resolved).isDirectory(); } catch { isDirectory = false; }
  if (!isDirectory) throw new Error(`任务包目录不存在或不是目录: ${dir}`);
  try { statSync(path.join(resolved, 'task.json')); }
  catch { throw new Error(`目录中缺少 task.json，无法当作任务包校验: ${dir}`); }
  const segments = resolved.split(path.sep);
  const tasksIndex = segments.lastIndexOf('tasks');
  const parentIsAgents = tasksIndex > 0 && segments[tasksIndex - 1] === '.1agents';
  if (!parentIsAgents || tasksIndex === segments.length - 1) {
    throw new Error(`无法从 ${dir} 推导 projectRoot 与 atomicTaskId；请改用 "validate <projectRoot> <atomicTaskId>"`);
  }
  const atomicTaskId = segments[segments.length - 1]!;
  const projectRoot = segments.slice(0, tasksIndex - 1).join(path.sep) || path.sep;
  if (!ATOMIC_TASK_ID_PATTERN.test(atomicTaskId)) {
    throw new Error(`任务包目录名不是合法的 atomicTaskId: ${atomicTaskId}`);
  }
  return { projectRoot, atomicTaskId };
}

async function printValidate(dir: string, id: string | undefined, asJson: boolean): Promise<void> {
  const { projectRoot, atomicTaskId } = resolveValidateTarget(dir, id);
  let loaded: Awaited<ReturnType<typeof loadAtomicTaskSpec>>;
  try {
    loaded = await loadAtomicTaskSpec(projectRoot, atomicTaskId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (asJson) console.log(JSON.stringify({ ok: false, id: atomicTaskId, error: message }, null, 2));
    else console.error(`✗ 校验失败: ${message}`);
    process.exitCode = 1;
    return;
  }
  const gateSummary = {
    script: loaded.spec.gates?.script?.runner ?? null,
    scriptRequired: loaded.spec.gates?.script ? loaded.spec.gates.script.required !== false : null,
    rubric: loaded.spec.gates?.rubric
      ? { path: loaded.spec.gates.rubric.path, enforcement: loaded.rubric?.enforcement ?? 'observe', threshold: loaded.rubric?.threshold ?? 0.8 }
      : null,
    nextStepCount: loaded.spec.suggestedNextSteps?.length ?? 0,
  };
  if (asJson) {
    console.log(JSON.stringify({
      ok: true, id: loaded.spec.id, version: loaded.spec.version, digest: loaded.digest,
      taskDir: loaded.taskDir, gates: gateSummary,
    }, null, 2));
    return;
  }
  console.log(`✓ 任务包校验通过`);
  console.log(`  id       : ${loaded.spec.id}`);
  console.log(`  version  : ${loaded.spec.version}`);
  console.log(`  digest   : ${loaded.digest}`);
  console.log(`  taskDir  : ${loaded.taskDir}`);
  console.log(`  脚本门禁 : ${gateSummary.script ?? '(未声明)'}${gateSummary.scriptRequired === false ? '（可观察）' : gateSummary.script ? '（必需）' : ''}`);
  console.log(`  评分门禁 : ${gateSummary.rubric ? `${gateSummary.rubric.path} ${gateSummary.rubric.enforcement}（阈值 ${gateSummary.rubric.threshold}）` : '(未声明)'}`);
  console.log(`  下一步   : ${gateSummary.nextStepCount} 条（由网关按冻结规格下发）`);
}

export async function runTaskCli(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const asJson = rest.includes('--json');
  const positional = rest.filter(arg => arg !== '--json');
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(usage('acp-service'));
      return;
    case 'schema':
      printSchema(asJson);
      return;
    case 'validate': {
      const dir = positional[0];
      if (!dir) throw new Error('task validate 需要一个目录：validate <projectRoot> <atomicTaskId> 或 validate <taskDir>');
      await printValidate(dir, positional[1], asJson);
      return;
    }
    default:
      console.error(`未知的 task 子命令: ${command}`);
      console.log(usage('acp-service'));
      process.exitCode = 1;
  }
}
