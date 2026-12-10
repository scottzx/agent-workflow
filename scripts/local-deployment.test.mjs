import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activateStage, assertRestartTargetAllowed, assertServiceUptimePreserved, checkGatewayDrain, DEFAULT_ACP_SERVICE_URL, DEFAULT_GATEWAY_URL, fileInventory, inventoryHash, parseCliArgs, PROTECTED_DAEMON_LABELS, resolveReleaseTarball, rollbackActivation, sha256, sourceFiles, stageRelease, syncDesktopProfile, verifyDependencies, verifyInstalledPackage, verifyLiveCssSync, verifyRelease, verifyResolvedDependencies, verifyStage, versionSatisfies } from './local-deployment.mjs';
const sourceManifest = JSON.parse(readFileSync(new URL('../packages/service/package.json', import.meta.url), 'utf8'));
const save = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const saveJSON = (path, value) => save(path, JSON.stringify(value));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), '1acp-local-deploy-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, 'release'), packageDirectory = join(root, 'packed/package'), dependencies = join(root, 'deps');
  mkdirSync(release); mkdirSync(dependencies);
  const manifest = { ...sourceManifest, dependencies: { sample: '^1.2.3' } };
  const targets = [...Object.values(manifest.exports).flatMap(value => typeof value === 'string' ? [value] : Object.values(value)), ...Object.values(manifest.bin), 'vendor/runtime/package.json', 'vendor/dsh/service-worker.js'];
  for (const target of targets) save(join(packageDirectory, target), 'fixture\n');
  saveJSON(join(packageDirectory, 'package.json'), manifest);
  save(join(packageDirectory, manifest.dsh.bundle.patch), `- name: '${manifest.name}'\n- name: '${manifest.name}/dsh-a2a'\n`);
  save(join(packageDirectory, manifest.exports['./client']), `load({id:"${manifest.name}"});\n`);
  saveJSON(join(dependencies, 'sample/package.json'), { name: 'sample', version: '1.3.0' });
  save(join(dependencies, 'sample/index.js'), 'module.exports = {};\n');
  const source = join(root, 'source'); save(join(source, 'package.json'), '{"private":true}');
  for (const [name, directory, entries] of [['package.tgz', join(root, 'packed'), ['package']], ['source.tar.gz', source, ['.']], ['dependencies.tar.gz', dependencies, ['.']]]) {
    execFileSync('tar', ['-czf', join(release, name), '-C', directory, ...entries]);
  }
  const artifact = (filename, directory) => { const inventory = fileInventory(directory); return { filename, sha256: sha256(readFileSync(join(release, filename))), inventory, inventorySha256: inventoryHash(inventory) }; };
  const receipt = { schemaVersion: 1, releaseId: '0.8.1-local.fixture', package: { name: manifest.name, version: manifest.version, ...artifact('package.tgz', packageDirectory) }, source: artifact('source.tar.gz', source), dependencies: artifact('dependencies.tar.gz', dependencies), toolchain: { platform: process.platform, arch: process.arch } };
  saveJSON(join(release, 'release-manifest.json'), receipt);
  return { root, release, packageDirectory, dependencies, receipt };
}
test('direct dependency ranges reject mismatches and unknown syntax, including npm aliases', t => {
  for (const [v, range, expected] of [['1.9.0','^1.2.3',true],['2.0.0','^1.2.3',false],['0.2.9','^0.2.1',true],['0.3.0','^0.2.1',false],['0.0.2','^0.0.1',false],['1.3.0','~1.2.3',false],['1.2.4','~1.2.3',true],['1.3.0','npm:sample@^1.2.3',true],['1.3.0','*',false]]) assert.equal(versionSatisfies(v,range),expected,`${v} ${range}`);
  const f = fixture(t);
  assert.equal(verifyDependencies(f.dependencies, { dependencies: { sample: '^1.2.3' } })[0].version, '1.3.0');
  assert.throws(() => verifyDependencies(f.dependencies, { dependencies: { sample: '^2.0.0' } }), /does not satisfy/);
  assert.throws(() => verifyDependencies(f.dependencies, { dependencies: { sample: 'npm:other@^1.2.3' } }), /alias/);
});
test('source capture includes tracked .1agents definitions and excludes private live data even when tracked', t => {
  const root = mkdtempSync(join(tmpdir(), '1acp-project-role-source-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const definitions = ['.1agents/README.md', '.1agents/roles/ppt-beautifier/profile.json', '.1agents/roles/ppt-beautifier/ROLE.md', '.1agents/config/role-skills.example.json', '.1agents/config/project-discovery.example.json', '.1agents/config/wechat-stock.example.json', '.1agents/roles/wechat-stock-replenisher/role.example.json', 'examples/activepieces/wechat-stock/bridge.mjs'];
  const privateFiles = ['.1agents/config/role-skills.local.json', '.1agents/config/project-discovery.local.json', '.1agents/config/credentials.json', '.1agents/cache/roles/locks/task.json', '.1agents/state/a2a-gateway/targets.json', '.1agents/state/a2a-gateway/project-discovery/discovery.json', '.1agents/workspaces/ppt-beautifier/artifacts/final.pptx', '.1agents/roles/ppt-beautifier/.env'];
  for (const path of [...definitions, ...privateFiles]) save(join(root, path), 'fixture');
  const legacyRole = 'roles/ppt-beautifier/profile.json';
  save(join(root, legacyRole), 'legacy source before directory migration');
  execFileSync('git', ['add', '--', ...definitions, ...privateFiles, legacyRole], { cwd: root });
  rmSync(join(root, 'roles'), { recursive: true });
  symlinkSync('.1agents/roles', join(root, 'roles'), 'dir');
  save(join(root, '.1agents/roles/untracked/profile.json'), 'not yet reviewed source');
  save(join(root, 'scripts/entry.mjs'), 'source');
  assert.deepEqual(sourceFiles(root), [...definitions, 'scripts/entry.mjs'].sort());
});
test('input fingerprints reflect file bytes and executable bits, reject external symlinks and chains', t => {
  const f=fixture(t), directory=join(f.root,'fingerprint'); save(join(directory,'input.txt'),'original');
  const before=inventoryHash(fileInventory(directory));
  assert.equal(inventoryHash(fileInventory(directory)),before);
  save(join(directory,'input.txt'),'modified'); assert.notEqual(inventoryHash(fileInventory(directory)),before);
  const textHash=inventoryHash(fileInventory(directory)); chmodSync(join(directory,'input.txt'),0o755); assert.notEqual(inventoryHash(fileInventory(directory)),textHash);
  symlinkSync('/etc/passwd',join(directory,'external')); assert.throws(()=>fileInventory(directory),/External symlink/);
});
test('one immutable tarball restores two complete installations offline with identical inventories', t => {
  const f=fixture(t), first=join(f.root,'first'), second=join(f.root,'second');
  const a=stageRelease({release:f.release,target:first}), b=stageRelease({release:f.release,target:second});
  assert.equal(a.offline,true); assert.equal(a.packageSha256,b.packageSha256); assert.equal(a.packageInventorySha256,b.packageInventorySha256);
  assert.equal(inventoryHash(fileInventory(join(first,'node_modules'))),inventoryHash(fileInventory(join(second,'node_modules'))));
  assert.equal(verifyStage(first).releaseId,f.receipt.releaseId); assert.equal(verifyStage(second).releaseId,f.receipt.releaseId);
  save(join(first,'node_modules/@1agents/acp-service/dist/src/a2a/index.js'),'tampered'); assert.throws(()=>verifyStage(first),/checksum/);
});
test('archive checksum corruption is rejected before staging or activation', t => {
  const f=fixture(t); save(join(f.release,'package.tgz'),'tampered');
  assert.throws(()=>verifyRelease(f.release),/checksum/);
  const target=join(f.root,'not-created'); assert.throws(()=>stageRelease({release:f.release,target}),/checksum/); assert.equal(existsSync(target),false);
});
test('both package faces and root-loading DSH patch must be present', t => {
  const f=fixture(t); assert.equal(verifyInstalledPackage(f.packageDirectory).name,sourceManifest.name);
  save(join(f.packageDirectory,sourceManifest.dsh.bundle.patch),"- name: '@1agents/acp-service/dsh'\n"); assert.throws(()=>verifyInstalledPackage(f.packageDirectory),/package root/);
  save(join(f.packageDirectory,sourceManifest.dsh.bundle.patch),`- name: '${sourceManifest.name}'\n- name: '${sourceManifest.name}/dsh-a2a'\n`);
  save(join(f.packageDirectory,sourceManifest.exports['./client']),'load({id:"wrong"});'); assert.throws(()=>verifyInstalledPackage(f.packageDirectory),/Client registration/);
});
test('activation and rollback replace only the package slot and preserve unrelated profile/config state', t => {
  const f=fixture(t), stage=join(f.root,'stage'); stageRelease({release:f.release,target:stage});
  const target=join(f.root,'profile/node_modules/@1agents/acp-service'), config=join(f.root,'profile/settings.json'), receiptPath=join(f.root,'activation.json');
  save(join(target,'old.txt'),'old installation'); save(config,'unchanged private settings');
  const activation=activateStage({stage,target,receiptPath}); assert.equal(activation.releaseId,f.receipt.releaseId); assert.equal(verifyInstalledPackage(target).name,sourceManifest.name);
  assert.equal(readFileSync(config,'utf8'),'unchanged private settings');
  assert.equal(rollbackActivation(receiptPath).rolledBack,true); assert.equal(readFileSync(join(target,'old.txt'),'utf8'),'old installation'); assert.equal(readFileSync(config,'utf8'),'unchanged private settings');
});

test('dependency capture preserves relative .bin symlinks instead of rewriting absolute targets', t => {
  const f=fixture(t), base=join(f.root,'base'), copied=join(f.root,'copied');
  save(join(base,'example/bin.js'),'executable'); mkdirSync(join(base,'.bin')); symlinkSync('../example/bin.js',join(base,'.bin/example'));
  const before=inventoryHash(fileInventory(base));
  cpSync(base,copied,{recursive:true,dereference:false,verbatimSymlinks:true});
  assert.equal(inventoryHash(fileInventory(copied)),before);
  assert.equal(fileInventory(copied).find(entry=>entry.path==='.bin/example').target,'../example/bin.js');
});

test('copy activation retains frozen dependencies at the host slot, resolves native host peers and rolls back', t => {
  const f=fixture(t), stage=join(f.root,'copy-stage'); stageRelease({release:f.release,target:stage});
  const target=join(f.root,'copy-profile/node_modules/@1agents/acp-service'), receiptPath=join(f.root,'copy-activation.json');
  save(join(target,'old.txt'),'old installation');
  saveJSON(join(f.root,'copy-profile/node_modules/native-peer/package.json'),{name:'native-peer',version:'1.0.0',main:'index.js'});
  save(join(f.root,'copy-profile/node_modules/native-peer/index.js'),'module.exports = "host peer";');
  const activation=activateStage({stage,target,receiptPath,mode:'copy'});
  assert.equal(activation.activationMode,'copy');
  assert.equal(verifyDependencies(join(target,'node_modules'),{dependencies:{sample:'^1.2.3'}})[0].version,'1.3.0');
  const nativePeer=execFileSync(process.execPath,['-e','process.stdout.write(require(require("node:module").createRequire(process.argv[1]).resolve("native-peer")))',join(target,'package.json')],{encoding:'utf8'});
  assert.equal(nativePeer,'host peer');
  assert.equal(inventoryHash(fileInventory(target)),activation.installedInventorySha256);
  assert.equal(rollbackActivation(receiptPath).rolledBack,true); assert.equal(readFileSync(join(target,'old.txt'),'utf8'),'old installation');
});
test('copy rollback refuses a modified installation without removing the active package or its backup', t => {
  const f=fixture(t), stage=join(f.root,'copy-stage-changed'); stageRelease({release:f.release,target:stage});
  const target=join(f.root,'copy-profile-changed/node_modules/@1agents/acp-service'), receiptPath=join(f.root,'copy-changed.json');
  save(join(target,'old.txt'),'old installation');
  const activation=activateStage({stage,target,receiptPath,mode:'copy'});
  save(join(target,'dist/src/a2a/index.js'),'changed after activation');
  assert.throws(()=>rollbackActivation(receiptPath),/contents changed/);
  assert.equal(readFileSync(join(target,'dist/src/a2a/index.js'),'utf8'),'changed after activation');
  assert.equal(readFileSync(join(activation.previous,'old.txt'),'utf8'),'old installation');
});

function buildTarballFixture(root, version, { packedVersion = version, marker = `version-${version}`, bundleNestedNodeModules = false, dependencies = { sample: '^1.2.3' } } = {}) {
  const pkgRoot = join(root, `packed-${version}-${packedVersion}-${Math.random().toString(16).slice(2, 8)}`);
  const packageDirectory = join(pkgRoot, 'package');
  const manifest = { ...sourceManifest, version: packedVersion, dependencies };
  const targets = [
    ...Object.values(manifest.exports).flatMap(value => typeof value === 'string' ? [value] : Object.values(value)),
    ...Object.values(manifest.bin),
    'vendor/runtime/package.json',
    'vendor/dsh/service-worker.js',
    'vendor/dsh-a2a/index.js',
  ];
  for (const target of targets) save(join(packageDirectory, target), `${marker}\n`);
  saveJSON(join(packageDirectory, 'package.json'), manifest);
  save(join(packageDirectory, manifest.dsh.bundle.patch), `- name: '${manifest.name}'\n- name: '${manifest.name}/dsh-a2a'\n`);
  save(join(packageDirectory, manifest.exports['./client']), `load({id:"${manifest.name}"});\n`);
  if (bundleNestedNodeModules) save(join(packageDirectory, 'node_modules/unexpected/index.js'), 'bad\n');
  const tgzPath = join(root, 'release', `1agents-acp-service-${version}.tgz`);
  mkdirSync(dirname(tgzPath), { recursive: true });
  execFileSync('tar', ['-czf', tgzPath, '-C', pkgRoot, 'package']);
  return tgzPath;
}

function desktopRepoFixture(t, version = '1.2.3') {
  const root = mkdtempSync(join(tmpdir(), '1acp-desktop-profile-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  saveJSON(join(root, 'packages/service/package.json'), { ...sourceManifest, version });
  const profileDir = join(root, 'desktop-profile');
  saveJSON(join(profileDir, 'node_modules/sample/package.json'), { name: 'sample', version: '1.3.0' });
  return { root, version, profileDir };
}

test('resolveReleaseTarball picks exact packages/service/package.json version and ignores older tarballs', t => {
  const { root, version } = desktopRepoFixture(t, '1.1.1');
  // Older tarball sorts lexicographically before 1.1.1; exact lookup must ignore it.
  buildTarballFixture(root, '0.10.5', { marker: 'stale-0.10.5' });
  assert.throws(() => resolveReleaseTarball(root), /Missing exact release tarball.*1\.1\.1/);

  const exactPath = buildTarballFixture(root, version, { marker: 'fresh-1.1.1' });
  const resolved = resolveReleaseTarball(root);
  assert.equal(resolved.version, '1.1.1');
  assert.equal(resolved.filename, '1agents-acp-service-1.1.1.tgz');
  assert.equal(resolved.archivePath, exactPath);
  assert.equal(resolved.sha256, sha256(readFileSync(exactPath)));
});

test('syncDesktopProfile atomically updates tarball & package dir while preserving nested node_modules', t => {
  const { root, version, profileDir } = desktopRepoFixture(t, '1.1.1');
  buildTarballFixture(root, '0.10.5', { marker: 'stale-0.10.5' });
  const exactTgz = buildTarballFixture(root, version, { marker: 'fresh-1.1.1' });

  const existingPkg = join(profileDir, 'node_modules/@1agents/acp-service');
  const existingTarball = join(profileDir, 'local/packages/1agents-acp-service-1.1.1.tgz');
  save(existingTarball, 'old-tgz-bytes');
  save(join(existingPkg, 'package.json'), JSON.stringify({ name: '@1agents/acp-service', version: '1.0.0' }));
  save(join(existingPkg, 'dist/src/a2a/index.js'), 'old-build\n');
  save(join(existingPkg, 'node_modules/preserved-dep/index.js'), 'nested-dep-ok\n');
  save(join(profileDir, 'settings.json'), '{"keep":true}\n');

  const receipt = syncDesktopProfile({ root, desktopProfileDir: profileDir });
  assert.equal(receipt.version, '1.1.1');
  assert.equal(receipt.preservedNestedNodeModules, true);
  assert.equal(sha256(readFileSync(existingTarball)), sha256(readFileSync(exactTgz)));
  assert.equal(JSON.parse(readFileSync(join(existingPkg, 'package.json'), 'utf8')).version, '1.1.1');
  assert.equal(readFileSync(join(existingPkg, 'dist/src/a2a/index.js'), 'utf8'), 'fresh-1.1.1\n');
  assert.equal(readFileSync(join(existingPkg, 'node_modules/preserved-dep/index.js'), 'utf8'), 'nested-dep-ok\n');
  assert.equal(readFileSync(join(profileDir, 'settings.json'), 'utf8'), '{"keep":true}\n');

  // Verify no stray staging or backup artifacts remain.
  assert.deepEqual(readdirSync(join(profileDir, 'local/packages')), ['1agents-acp-service-1.1.1.tgz']);
  assert.deepEqual(readdirSync(join(profileDir, 'node_modules/@1agents')), ['acp-service']);
});

test('syncDesktopProfile fails closed and rolls back on missing tarball, version mismatch, corrupt archive, or mid-swap failure', t => {
  const { root, version, profileDir } = desktopRepoFixture(t, '1.1.1');
  const existingPkg = join(profileDir, 'node_modules/@1agents/acp-service');
  const existingTarball = join(profileDir, 'local/packages/1agents-acp-service-1.1.1.tgz');
  const seedExisting = () => {
    rmSync(profileDir, { recursive: true, force: true });
    saveJSON(join(profileDir, 'node_modules/sample/package.json'), { name: 'sample', version: '1.3.0' });
    save(existingTarball, 'original-tgz-bytes');
    save(join(existingPkg, 'package.json'), JSON.stringify({ name: '@1agents/acp-service', version: '1.0.0' }));
    save(join(existingPkg, 'dist/src/a2a/index.js'), 'original-code\n');
    save(join(existingPkg, 'node_modules/preserved-dep/index.js'), 'original-nested\n');
  };
  const assertUntouched = () => {
    assert.equal(readFileSync(existingTarball, 'utf8'), 'original-tgz-bytes');
    assert.equal(JSON.parse(readFileSync(join(existingPkg, 'package.json'), 'utf8')).version, '1.0.0');
    assert.equal(readFileSync(join(existingPkg, 'dist/src/a2a/index.js'), 'utf8'), 'original-code\n');
    assert.equal(readFileSync(join(existingPkg, 'node_modules/preserved-dep/index.js'), 'utf8'), 'original-nested\n');
    assert.deepEqual(readdirSync(join(profileDir, 'local/packages')), ['1agents-acp-service-1.1.1.tgz']);
    assert.deepEqual(readdirSync(join(profileDir, 'node_modules/@1agents')), ['acp-service']);
  };

  // 1) Missing exact tarball
  seedExisting();
  assert.throws(() => syncDesktopProfile({ root, desktopProfileDir: profileDir }), /Missing exact release tarball/);
  assertUntouched();

  // 2) Tarball filename matches 1.1.1 but internal package.json version is 0.9.0
  seedExisting();
  buildTarballFixture(root, version, { packedVersion: '0.9.0', marker: 'wrong-version' });
  assert.throws(() => syncDesktopProfile({ root, desktopProfileDir: profileDir }), /does not match expected 1\.1\.1/);
  assertUntouched();

  // 3) Corrupt tarball bytes
  seedExisting();
  save(join(root, 'release', `1agents-acp-service-${version}.tgz`), 'not-a-valid-gzip-tarball');
  assert.throws(() => syncDesktopProfile({ root, desktopProfileDir: profileDir }));
  assertUntouched();

  // 4) Valid tarball, simulated mid-swap crash after tarball swap and nested node_modules move
  seedExisting();
  buildTarballFixture(root, version, { marker: 'valid-new' });
  assert.throws(
    () => syncDesktopProfile({
      root,
      desktopProfileDir: profileDir,
      hooks: { beforePackageSwap: () => { throw new Error('simulated swap crash'); } },
    }),
    /simulated swap crash/,
  );
  assertUntouched();
});

test('verifyLiveCssSync verifies byte-for-byte equality and reports mismatches or HTTP errors', async t => {
  let gatewayCss = 'body { height: 100dvh; }\n';
  let desktopCss = 'body { height: 100dvh; }\n';
  let desktopStatus = 200;

  const listen = handler => new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });

  const gw = await listen((req, res) => {
    if (req.url === '/workbench/ui/app.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(gatewayCss); }
    else { res.writeHead(404); res.end('not found'); }
  });
  const dt = await listen((req, res) => {
    if (req.url === '/workbench/ui/app.css') { res.writeHead(desktopStatus, { 'Content-Type': 'text/css' }); res.end(desktopCss); }
    else { res.writeHead(404); res.end('not found'); }
  });
  t.after(() => { gw.server.close(); dt.server.close(); });

  const ok = await verifyLiveCssSync({ gatewayUrl: gw.url, desktopUrl: dt.url });
  assert.equal(ok.matched, true);
  assert.equal(ok.byteLength, Buffer.byteLength(gatewayCss));
  assert.equal(ok.gateway.sha256, ok.desktop.sha256);

  desktopCss = 'body { height: auto; }\n';
  await assert.rejects(() => verifyLiveCssSync({ gatewayUrl: gw.url, desktopUrl: dt.url }), /Live CSS byte mismatch/);

  desktopStatus = 503;
  await assert.rejects(() => verifyLiveCssSync({ gatewayUrl: gw.url, desktopUrl: dt.url }), /Unexpected HTTP status.*503/);
});

test('parseCliArgs supports boolean --desktop-profile / --skip-live-check alongside key-value flags', () => {
  const parsed = parseCliArgs([
    'deploy', '--env', 'test', '--root', '.', '--desktop-profile',
    '--desktop-profile-dir', '/tmp/desktop', '--gateway-url', 'http://127.0.0.1:36814',
    '--desktop-url', 'http://127.0.0.1:3466', '--skip-live-check',
  ]);
  assert.equal(parsed.command, 'deploy');
  assert.deepEqual(parsed.options, {
    env: 'test',
    root: '.',
    desktopProfile: true,
    desktopProfileDir: '/tmp/desktop',
    gatewayUrl: 'http://127.0.0.1:36814',
    desktopUrl: 'http://127.0.0.1:3466',
    skipLiveCheck: true,
  });
});

test('CLI sync-desktop updates desktop profile and passes live CSS verification end-to-end', async t => {
  const { root, version, profileDir } = desktopRepoFixture(t, '1.1.1');
  buildTarballFixture(root, version, { marker: 'cli-e2e-1.1.1' });
  const css = '.acp-workbench { height: 100dvh; }\n';
  const listen = () => new Promise(resolve => {
    const server = http.createServer((req, res) => {
      if (req.url === '/workbench/ui/app.css') { res.writeHead(200); res.end(css); }
      else { res.writeHead(404); res.end(); }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
  const gw = await listen();
  const dt = await listen();
  t.after(() => { gw.server.close(); dt.server.close(); });

  const scriptPath = fileURLToPath(new URL('./local-deployment.mjs', import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [
    scriptPath, 'sync-desktop', '--root', root, '--desktop-profile-dir', profileDir,
    '--gateway-url', gw.url, '--desktop-url', dt.url,
  ], { encoding: 'utf8' });
  const output = JSON.parse(stdout);
  assert.equal(output.desktopProfile.version, '1.1.1');
  assert.equal(output.liveCssCheck.matched, true);
  assert.equal(output.liveCssCheck.byteLength, Buffer.byteLength(css));
  assert.equal(output.liveCssCheck.sha256, sha256(Buffer.from(css)));
});

test('syncDesktopProfile fails closed on symlinked package slot or bundled node_modules without mutating external dirs', t => {
  const { root, version, profileDir } = desktopRepoFixture(t, '1.1.1');
  buildTarballFixture(root, version, { marker: 'fresh-1.1.1' });

  // External target directory that a symlinked node_modules/@1agents/acp-service points to.
  const external = join(root, 'external-installation');
  save(join(external, 'package.json'), JSON.stringify({ name: '@1agents/acp-service', version: '1.0.0' }));
  save(join(external, 'node_modules/preserved-dep/index.js'), 'external-dep\n');
  mkdirSync(join(profileDir, 'node_modules/@1agents'), { recursive: true });
  symlinkSync(external, join(profileDir, 'node_modules/@1agents/acp-service'), 'dir');

  assert.throws(() => syncDesktopProfile({ root, desktopProfileDir: profileDir }), /Refusing to sync over symlinked package slot/);
  assert.equal(readFileSync(join(external, 'node_modules/preserved-dep/index.js'), 'utf8'), 'external-dep\n', 'external nested node_modules must stay untouched');

  // Fresh profile with a tarball that illegally bundles node_modules must also be rejected.
  const freshProfile = join(root, 'fresh-profile');
  buildTarballFixture(root, version, { marker: 'bad-nested', bundleNestedNodeModules: true });
  assert.throws(() => syncDesktopProfile({ root, desktopProfileDir: freshProfile }), /must not bundle nested node_modules/);

  // Fresh install mid-swap failure leaves no installed tarball or package dir.
  saveJSON(join(freshProfile, 'node_modules/sample/package.json'), { name: 'sample', version: '1.3.0' });
  buildTarballFixture(root, version, { marker: 'clean-1.1.1' });
  assert.throws(
    () => syncDesktopProfile({
      root,
      desktopProfileDir: freshProfile,
      hooks: { beforePackageSwap: () => { throw new Error('fresh swap fail'); } },
    }),
    /fresh swap fail/,
  );
  assert.equal(existsSync(join(freshProfile, 'local/packages/1agents-acp-service-1.1.1.tgz')), false);
  assert.equal(existsSync(join(freshProfile, 'node_modules/@1agents/acp-service')), false);
});

test('syncDesktopProfile fails closed on incompatible hoisted dependency and accepts nested override', t => {
  const { root, version, profileDir } = desktopRepoFixture(t, '1.1.21');
  const existingPkg = join(profileDir, 'node_modules/@1agents/acp-service');
  const existingTarball = join(profileDir, 'local/packages/1agents-acp-service-1.1.21.tgz');
  const deps = { sample: '^1.2.3', '@1agents/dreammate-network': '^0.10.0' };
  buildTarballFixture(root, version, { marker: 'fresh-1.1.21', dependencies: deps });

  save(existingTarball, 'old-tgz');
  saveJSON(join(existingPkg, 'package.json'), { name: '@1agents/acp-service', version: '1.1.16' });
  save(join(existingPkg, 'dist/src/a2a/index.js'), 'old-code\n');

  // 1) Missing declared dependency fails closed before swap.
  assert.throws(
    () => syncDesktopProfile({ root, desktopProfileDir: profileDir }),
    /Missing declared dependency @1agents\/dreammate-network \(required \^0\.10\.0\)/,
  );
  assert.equal(readFileSync(existingTarball, 'utf8'), 'old-tgz');
  assert.equal(readFileSync(join(existingPkg, 'dist/src/a2a/index.js'), 'utf8'), 'old-code\n');

  // 2) Hoisted incompatible 0.5.0 fails closed before swap (reproduces flat node_modules conflict).
  saveJSON(join(profileDir, 'node_modules/@1agents/dreammate-network/package.json'), {
    name: '@1agents/dreammate-network',
    version: '0.5.0',
  });
  assert.throws(
    () => syncDesktopProfile({ root, desktopProfileDir: profileDir }),
    /Dependency @1agents\/dreammate-network@0\.5\.0 .* does not satisfy \^0\.10\.0/,
  );
  assert.equal(readFileSync(existingTarball, 'utf8'), 'old-tgz');
  assert.equal(readFileSync(join(existingPkg, 'dist/src/a2a/index.js'), 'utf8'), 'old-code\n');

  // 3) Nested 0.10.0 shadows hoisted 0.5.0 (matching Node resolution) -> sync succeeds and preserves nested dir.
  saveJSON(join(existingPkg, 'node_modules/@1agents/dreammate-network/package.json'), {
    name: '@1agents/dreammate-network',
    version: '0.10.0',
  });
  const receipt = syncDesktopProfile({ root, desktopProfileDir: profileDir });
  assert.equal(receipt.version, '1.1.21');
  assert.equal(receipt.preservedNestedNodeModules, true);
  assert.equal(readFileSync(join(existingPkg, 'dist/src/a2a/index.js'), 'utf8'), 'fresh-1.1.21\n');
  assert.equal(
    JSON.parse(readFileSync(join(existingPkg, 'node_modules/@1agents/dreammate-network/package.json'), 'utf8')).version,
    '0.10.0',
  );
  const netDep = receipt.resolvedDependencies.find(d => d.name === '@1agents/dreammate-network');
  assert.equal(netDep?.version, '0.10.0');
  assert.equal(netDep?.resolvedFrom, join(existingPkg, 'node_modules'));

  // Direct unit check on verifyResolvedDependencies order.
  const direct = verifyResolvedDependencies(
    [join(existingPkg, 'node_modules'), join(profileDir, 'node_modules')],
    { dependencies: deps },
  );
  assert.equal(direct.find(d => d.name === 'sample')?.resolvedFrom, join(profileDir, 'node_modules'));
  assert.equal(direct.find(d => d.name === '@1agents/dreammate-network')?.resolvedFrom, join(existingPkg, 'node_modules'));
});

test('resolveReleaseTarball validates service-manifest.json commit/checksum provenance when present', t => {
  const { root, version } = desktopRepoFixture(t, '1.1.1');
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'commit-a'], { cwd: root });
  const commitA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const tgz = buildTarballFixture(root, version, { marker: 'commit-a' });
  saveJSON(join(root, 'release/service-manifest.json'), {
    sha: commitA,
    filename: `1agents-acp-service-${version}.tgz`,
    sha256: sha256(readFileSync(tgz)),
  });
  assert.equal(resolveReleaseTarball(root).version, version);

  // New commit without re-running pack must fail provenance check.
  save(join(root, 'changed.txt'), 'commit-b\n');
  execFileSync('git', ['add', 'changed.txt'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'commit-b'], { cwd: root });
  assert.throws(() => resolveReleaseTarball(root), /belongs to commit.*re-run pnpm run pack/);

  // Explicit archivePath + expectedSha256 (used by deployEnvironment) installs that exact captured tarball instead of stale release/.
  const capturedDir = join(root, 'captured');
  const freshTgz = buildTarballFixture(capturedDir, version, { marker: 'captured-from-deploy' });
  const freshSha = sha256(readFileSync(freshTgz));
  const profileDir = join(root, 'deploy-profile');
  saveJSON(join(profileDir, 'node_modules/sample/package.json'), { name: 'sample', version: '1.3.0' });
  assert.throws(() => syncDesktopProfile({ root, desktopProfileDir: profileDir, archivePath: freshTgz, expectedSha256: '0'.repeat(64) }), /checksum mismatch/);
  const synced = syncDesktopProfile({ root, desktopProfileDir: profileDir, archivePath: freshTgz, expectedSha256: freshSha });
  assert.equal(synced.archiveSha256, freshSha);
  assert.equal(readFileSync(join(profileDir, 'node_modules/@1agents/acp-service/dist/src/a2a/index.js'), 'utf8'), 'captured-from-deploy\n');
});

test('verifyLiveCssSync wraps body-phase timeout with endpoint identity and parseCliArgs rejects unknown or empty flags', async t => {
  const listen = handler => new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
  const fast = await listen((_req, res) => { res.writeHead(200); res.end('body{}'); });
  const stalled = await listen((_req, res) => { res.writeHead(200); res.flushHeaders(); /* intentionally hang body */ });
  t.after(() => { fast.server.close(); stalled.server.close(); });

  await assert.rejects(
    () => verifyLiveCssSync({ gatewayUrl: fast.url, desktopUrl: stalled.url, timeoutMs: 150 }),
    /Failed to fetch desktop CSS at http:\/\/127\.0\.0\.1:\d+\/workbench\/ui\/app\.css/,
  );

  assert.throws(() => parseCliArgs(['deploy', '--env', 'test', '--root', '.', '--gateway-urll', 'http://x']), /Unknown option --gateway-urll/);
  assert.throws(() => parseCliArgs(['deploy', '--env', 'test', '--root', '']), /Expected --root value/);
});

// --- RCA deploy-drain / uptime-preservation / restart-target guards (#61) ---

const fetchReturning = (body, status = 200) => async () => ({ status, async json() { return body; } });

// Real gateway `/health` shape: counters live under `sessionDeliveryStats` (see
// `SessionDeliveryManager.summary()` in packages/service/src/a2a/session-delivery.ts), never at top level.
const drainStats = (overrides = {}) => ({
  bindings: 22,
  deliveries: { total: 536, pending: 0, dispatching: 0, retrying: 0, accepted: 536, unknown: 0, rejected: 0 },
  blockedOrigins: 0,
  subscriberDeliveries: { total: 4, pending: 0, dispatching: 0, retrying: 0, accepted: 4, unknown: 0, rejected: 0 },
  blockedTargets: 0,
  ...overrides,
});
const gatewayHealth = (stats = drainStats(), top = {}) => ({ status: 'ok', sessionDelivery: 'ok', sessionDeliveryStats: stats, ...top });

test('assertRestartTargetAllowed rejects the shared :36812 acp-service daemon across delimiter/whitespace/case bypasses', () => {
  assert.deepEqual([...PROTECTED_DAEMON_LABELS], ['com.1agents.acp-service']);
  const rejected = [
    'com.1agents.acp-service',
    'com.1agents.acp-service/',
    'com.1agents.acp-service//',
    'gui/502/ com.1agents.acp-service',
    'gui/502/com.1agents.acp-service',
    'COM.1AGENTS.ACP-SERVICE',
    'com.1agents.ACP-service',
    '  com.1agents.acp-service  ',
    '', '   ', '/', '//', null, undefined,
  ];
  for (const label of rejected) {
    assert.throws(
      () => assertRestartTargetAllowed(label),
      /excluded from gateway deployment restarts/,
      `label=${JSON.stringify(label)} must be rejected`,
    );
  }
  assert.equal(assertRestartTargetAllowed('com.1agents.a2a-gateway'), 'com.1agents.a2a-gateway');
  assert.equal(assertRestartTargetAllowed('  gui/502/com.1agents.a2a-gateway '), 'gui/502/com.1agents.a2a-gateway');
  assert.equal(assertRestartTargetAllowed('gui/502/ com.1agents.a2a-gateway'), 'gui/502/com.1agents.a2a-gateway');
});

test('checkGatewayDrain reads the real nested /health shape and fails closed on missing/garbled counters', async () => {
  assert.equal(DEFAULT_GATEWAY_URL, 'http://127.0.0.1:36814');

  const drained = await checkGatewayDrain({ gatewayUrl: 'http://gw.test', fetchImpl: fetchReturning(gatewayHealth()) });
  assert.equal(drained.drained, true);
  assert.deepEqual(drained.reasons, []);
  assert.equal(drained.pending, 0);
  assert.equal(drained.subscriberPending, 0);
  assert.equal(drained.blockedTargets, 0);
  assert.equal(drained.blockedOrigins, 0);
  assert.equal(drained.status, 'ok');
  assert.equal(drained.sessionDelivery, 'ok');
  // M4: the full raw health body (with sessions/identifiers) must not be surfaced.
  assert.equal('health' in drained, false);

  const missing = (mutate) => { const stats = drainStats(); mutate(stats); return stats; };
  const cases = [
    { stats: drainStats({ deliveries: { ...drainStats().deliveries, pending: 2 } }), match: /pending=2/ },
    { stats: drainStats({ blockedTargets: 1 }), match: /blockedTargets=1/ },
    { stats: drainStats({ blockedOrigins: 3 }), match: /blockedOrigins=3/ },
    { stats: drainStats({ subscriberDeliveries: { ...drainStats().subscriberDeliveries, pending: 4 } }), match: /subscriberPending=4/ },
    // missing required counters must fail closed (never treated as 0)
    { stats: missing(stats => { delete stats.blockedTargets; }), match: /blockedTargets=undefined/ },
    { stats: missing(stats => { delete stats.blockedOrigins; }), match: /blockedOrigins=undefined/ },
    { stats: missing(stats => { delete stats.deliveries.pending; }), match: /pending=undefined/ },
    // garbled counter types must fail closed
    { stats: drainStats({ blockedTargets: 'x' }), match: /blockedTargets="x"/ },
    { stats: drainStats({ subscriberDeliveries: { ...drainStats().subscriberDeliveries, pending: 'nope' } }), match: /subscriberPending="nope"/ },
    // status / sessionDelivery regressions
    { top: { status: 'down' }, match: /status="down"/ },
    { top: { sessionDelivery: 'degraded' }, match: /sessionDelivery="degraded"/ },
  ];
  for (const { stats, top, match } of cases) {
    const body = gatewayHealth(stats, top);
    const result = await checkGatewayDrain({ gatewayUrl: 'http://gw.test', fetchImpl: fetchReturning(body) });
    assert.equal(result.drained, false, `expected not drained for ${JSON.stringify(body)}`);
    assert.ok(result.reasons.some(reason => match.test(reason)), `expected ${match} in ${JSON.stringify(result.reasons)}`);
    await assert.rejects(
      () => checkGatewayDrain({ gatewayUrl: 'http://gw.test', fetchImpl: fetchReturning(body), strict: true }),
      match,
      'strict mode must throw listing the reasons',
    );
  }

  // `subscriberDeliveries` absent entirely is tolerated (older gateways) when everything else is clean.
  const noSubscriber = drainStats();
  delete noSubscriber.subscriberDeliveries;
  const withoutSubscriber = await checkGatewayDrain({ gatewayUrl: 'http://gw.test', fetchImpl: fetchReturning(gatewayHealth(noSubscriber)) });
  assert.equal(withoutSubscriber.drained, true);
  assert.equal(withoutSubscriber.subscriberPending, undefined);

  await assert.rejects(
    () => checkGatewayDrain({ gatewayUrl: 'http://gw.test', fetchImpl: fetchReturning({}, 503) }),
    /Unexpected HTTP status.*503/,
  );
  await assert.rejects(
    () => checkGatewayDrain({ gatewayUrl: 'http://gw.test', fetchImpl: async () => ({ status: 200, async json() { throw new Error('bad json'); } }) }),
    /not valid JSON/,
  );
});

test('assertServiceUptimePreserved validates baselines and fails closed on invalid beforeUptime', async () => {
  const ok = await assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', beforeUptime: 100, fetchImpl: fetchReturning({ status: 'ok', uptime: 160 }) });
  assert.equal(ok.ok, true);
  assert.equal(ok.afterUptime, 160);
  assert.equal(ok.deltaSeconds, 60);
  assert.equal(ok.baselineValidated, true);

  // No baseline: regression comparison is skipped, baselineValidated is false.
  const noBaseline = await assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', fetchImpl: fetchReturning({ status: 'ok', uptime: 160 }) });
  assert.equal(noBaseline.ok, true);
  assert.equal(noBaseline.deltaSeconds, null);
  assert.equal(noBaseline.baselineValidated, false);

  // Equal uptime is not a regression.
  const equal = await assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', beforeUptime: 160, fetchImpl: fetchReturning({ status: 'ok', uptime: 160 }) });
  assert.equal(equal.deltaSeconds, 0);
  assert.equal(equal.baselineValidated, true);

  await assert.rejects(
    () => assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', beforeUptime: 500, fetchImpl: fetchReturning({ status: 'ok', uptime: 3 }) }),
    /restarted unexpectedly: uptime regressed/,
  );

  // An invalid baseline must throw, never be silently dropped into an `ok: true` result.
  for (const badBaseline of [Number.NaN, Number.POSITIVE_INFINITY, null, '500', -1]) {
    await assert.rejects(
      () => assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', beforeUptime: badBaseline, fetchImpl: fetchReturning({ status: 'ok', uptime: 100 }) }),
      /Invalid beforeUptime/,
      `beforeUptime=${String(badBaseline)} must be rejected`,
    );
  }

  await assert.rejects(
    () => assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', fetchImpl: fetchReturning({ status: 'ok', uptime: -1 }) }),
    /invalid uptime/,
  );
  await assert.rejects(
    () => assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', fetchImpl: fetchReturning({ status: 'ok', uptime: 'nope' }) }),
    /invalid uptime/,
  );
  await assert.rejects(
    () => assertServiceUptimePreserved({ serviceUrl: 'http://acp.test', fetchImpl: fetchReturning({ status: 'down', uptime: 1 }) }),
    /status is not ok/,
  );
  assert.equal(DEFAULT_ACP_SERVICE_URL, 'http://127.0.0.1:36812');
});

test('CLI check-drain and check-acp-uptime print JSON and set the correct exit codes with real nested payloads', async t => {
  const scriptPath = fileURLToPath(new URL('./local-deployment.mjs', import.meta.url));
  let gatewayState = gatewayHealth(drainStats());
  let acpState = { status: 'ok', uptime: 100 };
  const listen = handler => new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
  const serveHealth = state => (req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(state())); }
    else { res.writeHead(404); res.end('not found'); }
  };
  const gw = await listen(serveHealth(() => gatewayState));
  const acp = await listen(serveHealth(() => acpState));
  t.after(() => { gw.server.close(); acp.server.close(); });

  const drainOk = await execFileAsync(process.execPath, [scriptPath, 'check-drain', '--gateway-url', gw.url], { encoding: 'utf8' });
  assert.equal(JSON.parse(drainOk.stdout).drained, true);

  gatewayState = gatewayHealth(drainStats({ deliveries: { ...drainStats().deliveries, pending: 5 } }));
  const drainBad = await execFileAsync(process.execPath, [scriptPath, 'check-drain', '--gateway-url', gw.url], { encoding: 'utf8' });
  assert.equal(JSON.parse(drainBad.stdout).drained, false);
  await assert.rejects(
    () => execFileAsync(process.execPath, [scriptPath, 'check-drain', '--gateway-url', gw.url, '--strict'], { encoding: 'utf8' }),
    err => { assert.equal(err.code, 1); assert.equal(JSON.parse(err.stdout).drained, false); return true; },
  );

  const uptimeOk = await execFileAsync(process.execPath, [scriptPath, 'check-acp-uptime', '--service-url', acp.url, '--before-uptime', '50'], { encoding: 'utf8' });
  const uptimeJson = JSON.parse(uptimeOk.stdout);
  assert.equal(uptimeJson.ok, true);
  assert.equal(uptimeJson.deltaSeconds, 50);
  assert.equal(uptimeJson.baselineValidated, true);

  acpState = { status: 'ok', uptime: 2 };
  await assert.rejects(
    () => execFileAsync(process.execPath, [scriptPath, 'check-acp-uptime', '--service-url', acp.url, '--before-uptime', '500'], { encoding: 'utf8' }),
    err => { assert.equal(err.code, 1); assert.match(err.stderr, /restarted unexpectedly|regressed/); return true; },
  );

  // Illegal `--before-uptime` values must exit non-zero and never emit an `ok: true` baseline.
  for (const bad of ['abc', '-5', 'Infinity']) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [scriptPath, 'check-acp-uptime', '--service-url', acp.url, '--before-uptime', bad], { encoding: 'utf8' }),
      err => { assert.equal(err.code, 1); assert.match(err.stderr, /Invalid --before-uptime/); return true; },
      `--before-uptime ${bad} must fail closed`,
    );
  }
  // Empty string is rejected by the arg parser itself (still a non-zero, non-ok path).
  await assert.rejects(
    () => execFileAsync(process.execPath, [scriptPath, 'check-acp-uptime', '--service-url', acp.url, '--before-uptime', ''], { encoding: 'utf8' }),
    err => { assert.equal(err.code, 1); return true; },
  );
});

test('CLI check-restart-target blocks the protected daemon and passes safe gateway labels', async () => {
  const scriptPath = fileURLToPath(new URL('./local-deployment.mjs', import.meta.url));
  for (const label of ['com.1agents.acp-service', 'com.1agents.acp-service/', 'COM.1AGENTS.ACP-SERVICE', 'gui/502/ com.1agents.acp-service', 'com.1agents.ACP-service']) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [scriptPath, 'check-restart-target', '--label', label], { encoding: 'utf8' }),
      err => { assert.equal(err.code, 1); assert.match(err.stderr, /excluded from gateway deployment restarts/); return true; },
      `label=${JSON.stringify(label)} must be blocked`,
    );
  }
  const ok = await execFileAsync(process.execPath, [scriptPath, 'check-restart-target', '--label', 'gui/502/com.1agents.a2a-gateway'], { encoding: 'utf8' });
  const parsedOk = JSON.parse(ok.stdout);
  assert.equal(parsedOk.safe, true);
  assert.equal(parsedOk.label, 'gui/502/com.1agents.a2a-gateway');
});

test('CLI check-drain never leaks session identifiers from sessions.inputRequiredAlerts', async t => {
  const scriptPath = fileURLToPath(new URL('./local-deployment.mjs', import.meta.url));
  const secretSessionId = 'session-live-SECRET-abc123';
  const secretContextId = 'ctx-live-SECRET-def456';
  const body = gatewayHealth(drainStats(), {
    sessions: { inputRequiredAlerts: [{ sessionId: secretSessionId, contextId: secretContextId }] },
  });
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
    else { res.writeHead(404); res.end('not found'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;

  const { stdout } = await execFileAsync(process.execPath, [scriptPath, 'check-drain', '--gateway-url', url], { encoding: 'utf8' });
  assert.equal(JSON.parse(stdout).drained, true);
  assert.equal(stdout.includes(secretSessionId), false, 'check-drain stdout must not leak sessionId');
  assert.equal(stdout.includes(secretContextId), false, 'check-drain stdout must not leak contextId');

  const result = await checkGatewayDrain({ gatewayUrl: url });
  assert.equal(JSON.stringify(result).includes(secretSessionId), false, 'library result must not leak sessionId');
  assert.equal(JSON.stringify(result).includes(secretContextId), false, 'library result must not leak contextId');
});

test('CLI entry runs through a symlinked script path instead of silently exiting 0', async t => {
  const realScript = fileURLToPath(new URL('./local-deployment.mjs', import.meta.url));
  const linkDir = mkdtempSync(join(tmpdir(), '1acp-symlink-cli-'));
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  const linkPath = join(linkDir, 'local-deployment-link.mjs');
  symlinkSync(realScript, linkPath);

  const body = gatewayHealth(drainStats());
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
    else { res.writeHead(404); res.end('not found'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;

  // Invoked through the symlink with --strict: a silent no-op (main() skipped) would print nothing and
  // exit 0, which the assertions below catch. The realpathSync entry normalization must run main().
  const { stdout } = await execFileAsync(process.execPath, [linkPath, 'check-drain', '--gateway-url', url, '--strict'], { encoding: 'utf8' });
  assert.ok(stdout.trim().length > 0, 'symlinked CLI must produce output instead of silently exiting 0');
  assert.equal(JSON.parse(stdout).drained, true);
});
