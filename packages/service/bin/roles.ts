/** Explicit role administration: provision Magpie workspace environments or manage trial/formal asset lifecycles. No model is invoked. */
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AssetLifecycleStore,
  assetKindSchema,
  createWorkspaceProvisioner,
  listEnvironmentManifests,
  readEnvironmentManifest,
  resolveMagpieBinary,
  resolveWorkspaceProvisionerMode,
  type AssetDependency,
} from '../src/roles/index.js';
import { settler } from './ticket.js';

const USAGE = `Usage: acp-service roles env status
       acp-service roles env setup [--yes]
       acp-service roles env list [--project-root DIRECTORY]
       acp-service roles env inspect --id ENV_ID [--project-root DIRECTORY]
       acp-service roles env apply --id ENV_ID --cwd DIRECTORY [--project-root DIRECTORY] [--require-git] [--mode auto|magpie|noop]
       acp-service roles env rm --cwd DIRECTORY [--keep-files] [--mode auto|magpie|noop]
       acp-service roles lifecycle save-trial --store DIRECTORY --role-dir DIRECTORY --kind preset|check|rubric|dag --id ID --path RELPATH --version VER [--dep KIND:ID[:DIGEST]]...
       acp-service roles lifecycle promote --store DIRECTORY --kind preset|check|rubric|dag --id ID --evidence TEXT [--digest SHA256]
       acp-service roles lifecycle fork --store DIRECTORY --kind preset|check|rubric|dag --id ID --version VER [--role-dir DIRECTORY]
       acp-service roles lifecycle rollback --store DIRECTORY --kind preset|check|rubric|dag --id ID --reason TEXT [--digest SHA256] [--role-dir DIRECTORY]
       acp-service roles lifecycle inspect --store DIRECTORY

env manages first-class Magpie environment manifests under .1agents/environments/<id>.magpie.json and delegates
workspace asset assembly/cleanup to Magpie Library (or falls back to noop when Magpie is not installed).
lifecycle binds trial/formal snapshots to real role directory files with SHA-256 verification and person-only formal promotion/rollback.`;

const MAGPIE_INSTALL_HINT: Record<string, string> = {
  darwin: 'curl -fsSL https://usemagpie.ai/install.sh | sh  (or: brew tap yetone/magpie-releases https://github.com/yetone/magpie-releases && brew install magpie)',
  linux: 'curl -fsSL https://usemagpie.ai/install.sh | sh',
  win32: 'scoop bucket add magpie https://github.com/yetone/magpie-releases && scoop install magpie/magpie',
};

async function detectMagpie(): Promise<{ installed: boolean; binary: string }> {
  const binary = await resolveMagpieBinary();
  if (binary !== 'magpie') {
    try {
      await access(binary);
      return { installed: true, binary };
    } catch {
      return { installed: false, binary };
    }
  }
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const ok = await new Promise<boolean>(done => {
    const child = spawn(probe, ['magpie'], { stdio: 'ignore' });
    child.on('error', () => done(false));
    child.on('exit', code => done(code === 0));
  });
  return { installed: ok, binary };
}

function parseDepSpecs(specs: string[] | undefined): AssetDependency[] {
  return (specs ?? []).map(spec => {
    const [rawKind, id, digest] = spec.split(':');
    if (!rawKind || !id) throw new Error(`Invalid --dep "${spec}"; expected KIND:ID[:SHA256]`);
    const kind = assetKindSchema.parse(rawKind);
    return { kind, id, ...(digest ? { digest } : {}) };
  });
}

async function runLifecycleCli(argv: string[]): Promise<void> {
  const action = argv[0];
  if (!action || !['save-trial', 'promote', 'fork', 'rollback', 'inspect'].includes(action)) {
    throw new Error('Unknown roles lifecycle command; use roles --help');
  }
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      store: { type: 'string' },
      'role-dir': { type: 'string' },
      kind: { type: 'string' },
      id: { type: 'string' },
      path: { type: 'string' },
      version: { type: 'string' },
      evidence: { type: 'string' },
      reason: { type: 'string' },
      digest: { type: 'string' },
      dep: { type: 'string', multiple: true },
    },
    strict: true,
  });
  if (!values.store) throw new Error('--store is required');
  const store = new AssetLifecycleStore(resolve(values.store));
  const actor = settler().kind === 'coach' ? 'coach' : 'person';

  if (action === 'inspect') {
    console.log(JSON.stringify(await store.inspect(), null, 2));
    return;
  }
  if (!values.kind || !values.id) throw new Error('--kind and --id are required');
  const kind = assetKindSchema.parse(values.kind);

  if (action === 'save-trial') {
    if (!values['role-dir'] || !values.path || !values.version) {
      throw new Error('--role-dir, --path, and --version are required for save-trial');
    }
    const saved = await store.saveTrialAsset({
      kind,
      id: values.id,
      sourceRoot: resolve(values['role-dir']),
      relativePath: values.path,
      version: values.version,
      dependencies: parseDepSpecs(values.dep),
      actor,
    });
    console.log(JSON.stringify(saved, null, 2));
    return;
  }
  if (action === 'promote') {
    if (!values.evidence) throw new Error('--evidence is required for promote');
    const promoted = await store.promoteTrialToFormal({
      kind,
      id: values.id,
      ...(values.digest ? { expectedDigest: values.digest } : {}),
      actor,
      evidence: values.evidence,
    });
    console.log(JSON.stringify(promoted, null, 2));
    return;
  }
  if (action === 'fork') {
    if (!values.version) throw new Error('--version is required for fork');
    const forked = await store.forkTrialFromFormal({
      kind,
      id: values.id,
      newVersion: values.version,
      actor,
      ...(values['role-dir'] ? { targetRoot: resolve(values['role-dir']) } : {}),
    });
    console.log(JSON.stringify(forked, null, 2));
    return;
  }
  if (!values.reason) throw new Error('--reason is required for rollback');
  const rolledBack = await store.rollbackFormalSnapshot({
    kind,
    id: values.id,
    ...(values.digest ? { targetDigest: values.digest } : {}),
    ...(values['role-dir'] ? { targetRoot: resolve(values['role-dir']) } : {}),
    actor,
    reason: values.reason,
  });
  console.log(JSON.stringify(rolledBack, null, 2));
}

async function runEnvCli(argv: string[]): Promise<void> {
  const action = argv[0];
  if (!action || !['status', 'setup', 'list', 'inspect', 'apply', 'rm'].includes(action)) {
    throw new Error('Unknown roles env command; use roles --help');
  }
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      id: { type: 'string' },
      cwd: { type: 'string' },
      'project-root': { type: 'string' },
      'require-git': { type: 'boolean' },
      'keep-files': { type: 'boolean' },
      mode: { type: 'string' },
      yes: { type: 'boolean' },
    },
    strict: true,
  });
  if (action === 'status') {
    const detected = await detectMagpie();
    const mode = resolveWorkspaceProvisionerMode();
    console.log(JSON.stringify({
      provisionerMode: mode,
      magpieInstalled: detected.installed,
      magpieBinary: detected.binary,
      optional: true,
      installHint: MAGPIE_INSTALL_HINT[process.platform] ?? MAGPIE_INSTALL_HINT.linux,
    }, null, 2));
    return;
  }
  if (action === 'setup') {
    const detected = await detectMagpie();
    if (detected.installed) {
      console.log(JSON.stringify({ ok: true, alreadyInstalled: true, magpieBinary: detected.binary }, null, 2));
      return;
    }
    const hint = MAGPIE_INSTALL_HINT[process.platform] ?? MAGPIE_INSTALL_HINT.linux;
    if (!values.yes || process.platform === 'win32') {
      console.log(JSON.stringify({
        ok: false,
        installed: false,
        optional: true,
        message: process.platform === 'win32'
          ? 'Run the Scoop command below to install optional Magpie CLI.'
          : 'Pass --yes to run the official Magpie installer, or run the command manually.',
        installCommand: hint,
      }, null, 2));
      return;
    }
    await new Promise<void>((done, fail) => {
      const child = spawn('sh', ['-c', 'curl -fsSL https://usemagpie.ai/install.sh | sh'], { stdio: 'inherit' });
      child.on('error', fail);
      child.on('exit', code => (code === 0 ? done() : fail(new Error(`Magpie installer exited with code ${code}`))));
    });
    const after = await detectMagpie();
    console.log(JSON.stringify({ ok: after.installed, magpieBinary: after.binary }, null, 2));
    return;
  }
  const projectRoot = resolve(values['project-root'] ?? process.cwd());
  if (action === 'list') {
    const records = await listEnvironmentManifests(projectRoot);
    console.log(JSON.stringify(records.map(r => ({
      environmentId: r.environmentId,
      relativePath: r.relativePath,
      manifestDigest: r.manifestDigest,
      version: r.manifest.version,
    })), null, 2));
    return;
  }
  if (action === 'inspect') {
    if (!values.id) throw new Error('--id is required');
    const record = await readEnvironmentManifest(projectRoot, values.id);
    console.log(JSON.stringify({
      environmentId: record.environmentId,
      relativePath: record.relativePath,
      manifestDigest: record.manifestDigest,
      manifest: record.manifest,
    }, null, 2));
    return;
  }
  const modeArg = values.mode as 'auto' | 'magpie' | 'noop' | undefined;
  if (modeArg && !['auto', 'magpie', 'noop'].includes(modeArg)) {
    throw new Error(`Invalid --mode "${modeArg}"; expected auto, magpie, or noop`);
  }
  const provisioner = createWorkspaceProvisioner(modeArg ? { mode: modeArg } : {});
  if (action === 'apply') {
    if (!values.id || !values.cwd) throw new Error('--id and --cwd are required');
    const receipt = await provisioner.prepare({
      projectRoot,
      cwd: resolve(values.cwd),
      environmentId: values.id,
      ...(values['require-git'] ? { requireGitAnchor: true } : {}),
    });
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }
  if (!values.cwd) throw new Error('--cwd is required');
  await provisioner.cleanup({ cwd: resolve(values.cwd), ...(values['keep-files'] ? { keepFiles: true } : {}) });
  console.log(JSON.stringify({ ok: true, cwd: resolve(values.cwd) }, null, 2));
}

export async function runRolesCli(argv: string[]): Promise<void> {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const command = argv[0];
  if (command === 'lifecycle') {
    await runLifecycleCli(argv.slice(1));
    return;
  }
  if (command === 'env') {
    await runEnvCli(argv.slice(1));
    return;
  }
  throw new Error('Unknown roles command; use roles --help');
}
