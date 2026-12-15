/** Local, immutable deployment receipts. Never publishes or restarts hosts; only touches desktop profile when explicitly requested via --desktop-profile / sync-desktop. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyPackageBuild } from './verify-package-build.mjs';
import { validateManifest } from './release-artifacts.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJSON = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)); };
/** JSON-level plain object test: excludes null, arrays and non-objects. */
const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const forbidden = path => /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|credentials(?:\.[^/]*)?|[^/]*\.(?:key|pem))$/.test(path);
const ownPackage = '@1agents/acp-service';
const withoutOwnPackage = path => path !== ownPackage && !path.startsWith(`${ownPackage}/`) && !forbidden(path);
const canonical = value => JSON.stringify(value);
export const inventoryHash = inventory => sha256(canonical(inventory));

/** Hash regular files and safe relative symlinks; never follow a link outside the captured root. */
export function fileInventory(root, filter = () => true) {
  root = realpathSync(resolve(root));
  const entries = [];
  function visit(directory) {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), rel = relative(root, path).split(sep).join('/');
      if (!filter(rel)) continue;
      const info = lstatSync(path);
      if (info.isDirectory()) visit(path);
      else if (info.isSymbolicLink()) {
        const target = readlinkSync(path);
        assert.ok(!isAbsolute(target) && inside(root, resolve(dirname(path), target)), `External symlink rejected: ${rel}`);
        // Check chains as well as the immediate lexical target.
        if (existsSync(path)) assert.ok(inside(root, realpathSync(path)), `External symlink chain rejected: ${rel}`);
        entries.push({ path: rel, kind: 'symlink', target });
      } else {
        assert.ok(info.isFile(), `Unsupported filesystem entry: ${rel}`);
        entries.push({ path: rel, kind: 'file', bytes: info.size, executable: Boolean(info.mode & 0o111), sha256: sha256(readFileSync(path)) });
      }
    }
  }
  visit(root);
  return entries.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

/** The lock currently uses exact and caret/tilde ranges; unknown syntax fails closed. */
export function versionSatisfies(version, range) {
  if (range.startsWith('npm:')) range = range.slice(range.lastIndexOf('@') + 1);
  const parsed = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(range);
  if (!parsed || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const a = version.split('.').map(Number), b = parsed.slice(2).map(Number);
  const compare = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  if (!parsed[1]) return compare(a, b) === 0;
  if (compare(a, b) < 0) return false;
  const upper = parsed[1] === '~' ? [b[0], b[1] + 1, 0] : b[0] ? [b[0] + 1, 0, 0] : b[1] ? [0, b[1] + 1, 0] : [0, 0, b[2] + 1];
  return compare(a, upper) < 0;
}
export function verifyDependencies(dependencyRoot, manifest) {
  return Object.entries(manifest.dependencies ?? {}).sort().map(([name, range]) => {
    const installed = json(join(dependencyRoot, name, 'package.json'));
    const expectedName = range.startsWith('npm:') ? range.slice(4, range.lastIndexOf('@')) : name;
    assert.equal(installed.name, expectedName, `Wrong dependency alias: ${name}`);
    assert.ok(versionSatisfies(installed.version, range), `Dependency ${name}@${installed.version} does not satisfy ${range}`);
    return { name, installedName: installed.name, version: installed.version, range };
  });
}
const lstatOrNull = path => { try { return lstatSync(path); } catch { return null; } };

/**
 * Materialize a dependency root into a plain, inspectable directory image.
 *
 * A pnpm dependency root (`packages/service/node_modules`) is a web of symlinks into the pnpm
 * virtual store (`node_modules/.pnpm/...`). `fileInventory()` intentionally rejects any symlink
 * that leaves its root, so a raw copy cannot produce the dependency image. This helper only
 * dereferences symlinks whose real path stays inside the real `dependencyRoot` or the real
 * `virtualStoreRoot`; anything else (for example `/etc/passwd` or a dangling external link)
 * still fails closed with `External symlink rejected: ...`.
 *
 * It walks the dependency graph from `manifest.dependencies`, materializes each package as
 * ordinary files (skipping `forbidden` sensitive files and nested `node_modules`), follows each
 * package's `dependencies`/`optionalDependencies`/`peerDependencies` through the pnpm container
 * `node_modules` (and the hoisted `.pnpm/node_modules`), and nests a conflicting version under
 * the dependent package's own `node_modules`. Required dependencies that cannot be resolved
 * fail closed. A legacy flat dependency root (no virtual-store links) keeps the historical
 * copy and external-symlink rejection behavior unchanged.
 */
export function materializeDependencyRoot({ dependencyRoot, destination, manifest, virtualStoreRoot }) {
  dependencyRoot = resolve(dependencyRoot);
  destination = resolve(destination);
  assert.ok(lstatOrNull(dependencyRoot), `Missing dependency root: ${dependencyRoot}`);
  const dependencyRootReal = realpathSync(dependencyRoot);

  const locateVirtualStore = start => {
    let dir = start;
    while (true) {
      const candidate = join(dir, 'node_modules', '.pnpm');
      if (existsSync(candidate)) return realpathSync(candidate);
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  };
  let virtualStoreReal = null;
  if (virtualStoreRoot !== undefined && virtualStoreRoot !== null) {
    const resolvedStore = resolve(virtualStoreRoot);
    assert.ok(existsSync(resolvedStore), `Missing pnpm virtual store: ${resolvedStore}`);
    virtualStoreReal = realpathSync(resolvedStore);
  } else {
    virtualStoreReal = locateVirtualStore(dependencyRootReal);
  }
  const allowedRoots = [dependencyRootReal, virtualStoreReal].filter(Boolean);
  const rejectExternal = label => { throw new Error(`External symlink rejected: ${label}`); };
  const resolveAllowedPath = (candidate, label) => {
    let real;
    try { real = realpathSync(candidate); } catch { rejectExternal(label); }
    if (!allowedRoots.some(root => inside(root, real))) rejectExternal(label);
    return real;
  };

  if (existsSync(destination)) assert.equal(readdirSync(destination).length, 0, `Dependency destination must be empty: ${destination}`);
  else mkdirSync(destination, { recursive: true, mode: 0o700 });

  // A flat dependency root has no symlink into the pnpm virtual store: keep the original
  // copy-everything behavior and the original strict external-symlink rejection verbatim.
  // Check both unscoped entries and scoped packages (`@scope/<pkg>`), because pnpm mounts scoped
  // dependencies as symlinks inside a real `@scope` directory.
  const isVirtualStoreLink = candidate => {
    const info = lstatOrNull(candidate);
    if (!info?.isSymbolicLink()) return false;
    try { return Boolean(virtualStoreReal) && inside(virtualStoreReal, realpathSync(candidate)); } catch { return false; }
  };
  const hasVirtualStoreLink = Boolean(virtualStoreReal) && readdirSync(dependencyRootReal).some(name => {
    const entryPath = join(dependencyRootReal, name);
    if (isVirtualStoreLink(entryPath)) return true;
    if (!name.startsWith('@')) return false;
    const scopeInfo = lstatOrNull(entryPath);
    if (!scopeInfo?.isDirectory() || scopeInfo.isSymbolicLink()) return false;
    return readdirSync(entryPath).some(pkg => isVirtualStoreLink(join(entryPath, pkg)));
  });
  if (!hasVirtualStoreLink) {
    fileInventory(dependencyRoot, withoutOwnPackage); // Reject external links before copying.
    cpSync(dependencyRoot, destination, {
      recursive: true, dereference: false, verbatimSymlinks: true,
      filter: path => { const rel = relative(dependencyRoot, path).split(sep).join('/'); return !rel || withoutOwnPackage(rel); },
    });
    return { destination, mode: 'copy', materialized: 0 };
  }

  const copyDirectoryContents = (sourceDir, destDir, labelPrefix, activeDirs = new Set()) => {
    const realSource = realpathSync(sourceDir);
    if (activeDirs.has(realSource)) return; // Symlink loop inside a package tree: already copied.
    activeDirs.add(realSource);
    mkdirSync(destDir, { recursive: true });
    for (const entry of readdirSync(sourceDir).sort()) {
      const source = join(sourceDir, entry), target = join(destDir, entry);
      const rel = labelPrefix ? `${labelPrefix}/${entry}` : entry;
      if (entry === 'node_modules' || forbidden(rel)) continue; // Nested node_modules is rebuilt from the dependency graph.
      const info = lstatSync(source);
      if (info.isDirectory()) {
        copyDirectoryContents(source, target, rel, activeDirs);
      } else if (info.isSymbolicLink()) {
        const real = resolveAllowedPath(source, rel);
        const realInfo = statSync(real);
        if (realInfo.isDirectory()) copyDirectoryContents(real, target, rel, activeDirs);
        else if (realInfo.isFile()) { cpSync(real, target); chmodSync(target, realInfo.mode & 0o7777); }
        else throw new Error(`Unsupported filesystem entry: ${rel}`);
      } else if (info.isFile()) {
        cpSync(source, target);
        chmodSync(target, info.mode & 0o7777);
      } else {
        throw new Error(`Unsupported filesystem entry: ${rel}`);
      }
    }
    activeDirs.delete(realSource);
  };

  const locations = new Map(); // destination path -> { name, sourceDir }
  const queue = [];
  const queued = new Set();
  const enqueue = (destDir, name, sourceDir) => {
    if (queued.has(destDir)) return;
    queued.add(destDir);
    locations.set(destDir, { name, sourceDir });
    queue.push({ destDir, name, sourceDir });
  };
  const resolveCandidate = (candidate, label) => {
    const info = lstatOrNull(candidate);
    if (!info) return null;
    const real = resolveAllowedPath(candidate, label);
    return statSync(real).isDirectory() ? real : null;
  };

  // Every declared dependency name becomes a path segment under `destination`, so reject absolute
  // names and any `..` segment before the first join. `inside()` is the final lexical backstop.
  for (const name of Object.keys(manifest?.dependencies ?? {}).sort()) {
    assert.ok(!isAbsolute(name) && !name.split('/').includes('..') && inside(destination, resolve(destination, name)), `Invalid dependency name: ${name}`);
    const sourceDir = resolveCandidate(join(dependencyRootReal, name), name);
    assert.ok(sourceDir, `Missing declared dependency ${name} in dependency root`);
    enqueue(join(destination, name), name, sourceDir);
  }

  while (queue.length) {
    const item = queue.shift();
    copyDirectoryContents(item.sourceDir, item.destDir, item.name);
    const pkg = json(join(item.sourceDir, 'package.json'));
    const optionalNames = new Set(Object.keys(pkg.optionalDependencies ?? {}));
    const candidateDirs = [join(item.sourceDir, 'node_modules')];
    for (let dir = dirname(item.sourceDir); ; dir = dirname(dir)) {
      if (basename(dir) === 'node_modules') candidateDirs.push(dir);
      if (dirname(dir) === dir) break;
    }
    if (virtualStoreReal) candidateDirs.push(join(virtualStoreReal, 'node_modules'));
    candidateDirs.push(dependencyRootReal);

    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const depName of Object.keys(pkg[field] ?? {}).sort()) {
        if (depName === ownPackage) continue;
        assert.ok(!isAbsolute(depName) && !depName.split('/').includes('..') && inside(destination, resolve(destination, depName)), `Invalid dependency name: ${depName}`);
        let sourceDir = null;
        for (const dir of candidateDirs) {
          sourceDir = resolveCandidate(join(dir, depName), `${depName} (from ${item.name})`);
          if (sourceDir) break;
        }
        if (!sourceDir) {
          if (field === 'dependencies' && !optionalNames.has(depName)) {
            throw new Error(`Missing required transitive dependency ${depName} for ${item.name}`);
          }
          continue;
        }
        const topDest = join(destination, depName);
        const existing = locations.get(topDest);
        if (!existing) { enqueue(topDest, depName, sourceDir); continue; }
        if (existing.sourceDir === sourceDir) continue;
        const nestedDest = join(item.destDir, 'node_modules', depName);
        const nested = locations.get(nestedDest);
        if (!nested) { enqueue(nestedDest, depName, sourceDir); continue; }
        assert.equal(nested.sourceDir, sourceDir, `Conflicting versions for ${depName} in ${item.name}`);
      }
    }
  }

  const binDir = join(dependencyRootReal, '.bin');
  if (existsSync(binDir) && lstatSync(binDir).isDirectory()) copyDirectoryContents(binDir, join(destination, '.bin'), '.bin');

  return { destination, mode: 'materialize', materialized: locations.size };
}

/**
 * Verify every runtime dependency declared by `manifest` against an ordered list of `node_modules`
 * roots (nested package `node_modules` first, then hoisted profile `node_modules`), matching Node's
 * module resolution order. Fails closed if any declared dependency is missing or resolves to a
 * semver-incompatible version (e.g., hoisted 0.5.0 when ^0.10.0 is required).
 */
export function verifyResolvedDependencies(searchRoots, manifest) {
  const roots = searchRoots.filter(Boolean).map(p => resolve(p));
  return Object.entries(manifest.dependencies ?? {}).sort().map(([name, range]) => {
    let foundRoot;
    let pkgJsonPath;
    for (const root of roots) {
      const candidate = join(root, name, 'package.json');
      if (existsSync(candidate)) {
        foundRoot = root;
        pkgJsonPath = candidate;
        break;
      }
    }
    assert.ok(pkgJsonPath, `Missing declared dependency ${name} (required ${range}) in profile node_modules`);
    const installed = json(pkgJsonPath);
    const expectedName = range.startsWith('npm:') ? range.slice(4, range.lastIndexOf('@')) : name;
    assert.equal(installed.name, expectedName, `Wrong dependency alias: ${name}`);
    assert.ok(
      versionSatisfies(installed.version, range),
      `Dependency ${name}@${installed.version} (from ${foundRoot}) does not satisfy ${range}`,
    );
    return { name, installedName: installed.name, version: installed.version, range, resolvedFrom: foundRoot };
  });
}
export function verifyInstalledPackage(packageDirectory) {
  const manifest = json(join(packageDirectory, 'package.json'));
  assert.equal(manifest.name, ownPackage);
  assert.ok(!manifest.dependencies?.['@scottzx/1acp'] && !manifest.dependencies?.['@1agents/dsh-acp'] && !manifest.dependencies?.['@1agents/dsh-a2a'], 'Split packages must be embedded');
  const targets = [...Object.values(manifest.exports).flatMap(v => typeof v === 'string' ? [v] : Object.values(v)), ...Object.values(manifest.bin), 'vendor/runtime/package.json', 'vendor/dsh/service-worker.js', 'vendor/dsh-a2a/index.js'];
  for (const target of targets) {
    const path = resolve(packageDirectory, target);
    assert.ok(inside(packageDirectory, path) && statSync(path).isFile(), `Missing installed entrypoint: ${target}`);
  }
  const patch = readFileSync(join(packageDirectory, manifest.dsh.bundle.patch), 'utf8');
  assert.ok(patch.includes(`name: '${manifest.name}'`), 'DSH patch must load the package root');
  assert.ok(patch.includes(`name: '${manifest.name}/dsh-a2a'`), 'DSH patch must declare the embedded dsh-a2a subpath row');
  const client = readFileSync(join(packageDirectory, manifest.exports['./client']), 'utf8');
  assert.ok(client.includes(`id:"${manifest.name}"`), 'Client registration must match package name');
  return manifest;
}
export function sourceFiles(root) {
  const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--cached'], { cwd: root }).toString().split('\0').filter(Boolean));
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root }).toString().split('\0').filter(Boolean)
    // .1agents mixes source definitions and private live data: only explicitly
    // tracked role definitions, the guide and the public config examples belong in a release.
    .filter(path => path.startsWith('.1agents/')
      ? tracked.has(path) && /^\.1agents\/(?:README\.md|roles\/[A-Za-z0-9][A-Za-z0-9._:-]*\/(?:profile\.json|role\.example\.json|ROLE\.md)|config\/(?:role-skills|project-discovery|wechat-stock)\.example\.json)$/.test(path)
      : /^(?:packages\/|scripts\/|examples\/(?:ppt-beautifier|activepieces\/wechat-stock)\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|\.gitignore$|README\.md$)/.test(path))
    .filter(path => !/(?:^|\/)(?:node_modules|dist|dist-test|coverage|vendor|\.git)(?:\/|$)/.test(path) && !forbidden(path)).sort();
}
function snapshotSources(root, destination) {
  for (const path of sourceFiles(root)) {
    const original = join(root, path);
    if (!existsSync(original)) continue; // tracked deletions are captured by their absence and git status.
    assert.ok(!lstatSync(original).isSymbolicLink(), `Source symlinks need explicit review: ${path}`);
    mkdirSync(dirname(join(destination, path)), { recursive: true });
    cpSync(original, join(destination, path));
  }
  return fileInventory(destination);
}
function tarCreate(path, directory, entries = ['.']) {
  execFileSync('tar', ['-czf', path, '-C', directory, ...entries]);
}
function tarExtract(path, directory) {
  const names = execFileSync('tar', ['-tzf', path], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\n').filter(Boolean);
  for (const name of names) assert.ok(!isAbsolute(name) && !name.split('/').includes('..'), `Unsafe archive entry: ${name}`);
  mkdirSync(directory, { recursive: true });
  execFileSync('tar', ['-xzf', path, '-C', directory]);
}
function checkedFile(release, artifact) {
  assert.equal(basename(artifact.filename), artifact.filename, 'Artifact must be a local filename');
  const path = join(release, artifact.filename);
  assert.equal(sha256(readFileSync(path)), artifact.sha256, `Artifact checksum mismatch: ${artifact.filename}`);
  return path;
}

/** Capture already-built outputs. Build/test remain explicit upstream steps, never hidden in pack. */
export function captureRelease({ root, output, dependencyRoot, virtualStoreRoot }) {
  root = resolve(root); output = resolve(output); dependencyRoot = resolve(dependencyRoot);
  assert.ok(!existsSync(output), 'Release output already exists; choose an immutable new directory');
  verifyPackageBuild(root);
  const sourceManifest = json(join(root, 'packages/service/package.json'));
  verifyDependencies(dependencyRoot, sourceManifest);
  const candidateVirtualStore = resolve(virtualStoreRoot ?? join(root, 'node_modules', '.pnpm'));
  const anchoredVirtualStore = existsSync(candidateVirtualStore) ? realpathSync(candidateVirtualStore) : undefined;
  const scratch = mkdtempSync(join(tmpdir(), '1acp-local-release-'));
  mkdirSync(output, { recursive: true, mode: 0o700 });
  try {
    const sourceDirectory = join(scratch, 'source'); mkdirSync(sourceDirectory);
    const sourceInventory = snapshotSources(root, sourceDirectory);
    const sourceSha256 = inventoryHash(sourceInventory);
    const sourceArchive = join(output, 'source.tar.gz'); tarCreate(sourceArchive, sourceDirectory);
    execFileSync('pnpm', ['--filter', sourceManifest.name, 'pack', '--pack-destination', output], { cwd: root, stdio: 'inherit' });
    const packageFilename = `${sourceManifest.name.replace('@', '').replace('/', '-')}-${sourceManifest.version}.tgz`;
    const packageArchive = join(output, packageFilename);
    const unpacked = join(scratch, 'unpacked'); tarExtract(packageArchive, unpacked);
    const packedManifest = verifyInstalledPackage(join(unpacked, 'package'));
    validateManifest(packedManifest, sourceManifest); // pnpm resolves workspace devDependencies when packing.
    const packageInventory = fileInventory(join(unpacked, 'package'));
    const dependenciesDirectory = join(scratch, 'dependencies');
    materializeDependencyRoot({ dependencyRoot, destination: dependenciesDirectory, manifest: sourceManifest,
      ...(anchoredVirtualStore ? { virtualStoreRoot: anchoredVirtualStore } : {}) });
    const dependencyInventory = fileInventory(dependenciesDirectory);
    const dependenciesArchive = join(output, 'dependencies.tar.gz'); tarCreate(dependenciesArchive, dependenciesDirectory);
    const afterDirectory = join(scratch, 'source-after'); mkdirSync(afterDirectory);
    assert.equal(inventoryHash(snapshotSources(root, afterDirectory)), sourceSha256, 'Sources changed during capture; retry after edits stop');
    const packageSha256 = sha256(readFileSync(packageArchive));
    const manifest = {
      schemaVersion: 1, releaseId: `${sourceManifest.version}-local.${sourceSha256.slice(0, 12)}.${packageSha256.slice(0, 12)}`,
      createdAt: new Date().toISOString(), package: { name: sourceManifest.name, version: sourceManifest.version, filename: packageFilename, sha256: packageSha256, inventory: packageInventory, inventorySha256: inventoryHash(packageInventory) },
      source: { gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()),
        gitStatus: execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean),
        filename: 'source.tar.gz', sha256: sha256(readFileSync(sourceArchive)), inventory: sourceInventory, inventorySha256: sourceSha256,
        lockSha256: sha256(readFileSync(join(root, 'pnpm-lock.yaml'))) },
      dependencies: { filename: 'dependencies.tar.gz', sha256: sha256(readFileSync(dependenciesArchive)), inventory: dependencyInventory, inventorySha256: inventoryHash(dependencyInventory), direct: verifyDependencies(dependenciesDirectory, sourceManifest) },
      toolchain: { node: process.version, platform: process.platform, arch: process.arch, pnpm: execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim() },
      rebuild: { commands: ['tar -xzf source.tar.gz -C SOURCE', 'cd SOURCE', 'pnpm install --frozen-lockfile', 'pnpm link:dsh', 'pnpm build', 'pnpm test:integration'],
        prerequisite: 'Matching Node/pnpm and the target native DSH SDK checkout used by link:dsh; dependency installation may require its registry/cache. Source reconstruction and artifact deployment are separate checks.',
        sourceRebuildVerified: false, byteForByteSourceRebuildClaimed: false },
    };
    writeJSON(join(output, 'release-manifest.json'), manifest);
    return manifest;
  } catch (error) { rmSync(output, { recursive: true, force: true }); throw error; }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
export function verifyRelease(release) {
  release = resolve(release);
  const manifest = json(join(release, 'release-manifest.json'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.package.name, ownPackage);
  for (const artifact of [manifest.package, manifest.source, manifest.dependencies]) {
    checkedFile(release, artifact);
    assert.equal(inventoryHash(artifact.inventory), artifact.inventorySha256, 'Inventory checksum mismatch');
  }
  return manifest;
}
/** Entire runtime installation is restored offline. No npm lifecycle scripts or config/state writes. */
export function stageRelease({ release, target }) {
  release = resolve(release); target = resolve(target);
  assert.ok(!existsSync(target), 'Stage target already exists');
  const manifest = verifyRelease(release);
  assert.equal(process.platform, manifest.toolchain.platform, 'Dependency image platform mismatch');
  assert.equal(process.arch, manifest.toolchain.arch, 'Dependency image architecture mismatch');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  try {
    const dependencyRoot = join(target, 'node_modules');
    tarExtract(checkedFile(release, manifest.dependencies), dependencyRoot);
    assert.equal(inventoryHash(fileInventory(dependencyRoot)), manifest.dependencies.inventorySha256, 'Dependency image differs after extraction');
    const unpacked = join(target, '.unpack'); tarExtract(checkedFile(release, manifest.package), unpacked);
    const packageDirectory = join(dependencyRoot, ownPackage); mkdirSync(dirname(packageDirectory), { recursive: true });
    renameSync(join(unpacked, 'package'), packageDirectory); rmSync(unpacked, { recursive: true });
    verifyInstalledPackage(packageDirectory);
    assert.equal(inventoryHash(fileInventory(packageDirectory)), manifest.package.inventorySha256, 'Installed package differs from tarball');
    verifyDependencies(dependencyRoot, json(join(packageDirectory, 'package.json')));
    writeJSON(join(target, 'package.json'), { name: '1acp-immutable-local-deployment', private: true, type: 'module', dependencies: { [ownPackage]: `file:${join(release, manifest.package.filename)}` } });
    const receipt = { schemaVersion: 1, releaseId: manifest.releaseId, release: resolve(release), stagedAt: new Date().toISOString(), packageDirectory, packageSha256: manifest.package.sha256, packageInventorySha256: manifest.package.inventorySha256, dependenciesInventorySha256: manifest.dependencies.inventorySha256, offline: true };
    writeJSON(join(target, 'deployment-receipt.json'), receipt);
    return receipt;
  } catch (error) { rmSync(target, { recursive: true, force: true }); throw error; }
}
export function verifyStage(target) {
  target = resolve(target);
  const receipt = json(join(target, 'deployment-receipt.json'));
  const manifest = verifyRelease(receipt.release);
  assert.equal(receipt.releaseId, manifest.releaseId);
  assert.equal(receipt.packageDirectory, join(target, 'node_modules', ownPackage));
  verifyInstalledPackage(receipt.packageDirectory);
  assert.equal(inventoryHash(fileInventory(receipt.packageDirectory)), manifest.package.inventorySha256, 'Staged package checksum mismatch');
  const dependencies = fileInventory(join(target, 'node_modules'), withoutOwnPackage);
  assert.equal(inventoryHash(dependencies), manifest.dependencies.inventorySha256, 'Staged dependencies checksum mismatch');
  verifyDependencies(join(target, 'node_modules'), json(join(receipt.packageDirectory, 'package.json')));
  return receipt;
}
/** Caller must first stop the idle host. Only the explicit package slot is changed. */
export function activateStage({ stage, target, receiptPath, mode = 'symlink' }) {
  assert.ok(mode === 'symlink' || mode === 'copy', 'Activation mode must be symlink or copy');
  const staged = verifyStage(stage); target = resolve(target); receiptPath = resolve(receiptPath);
  assert.ok(!existsSync(receiptPath), 'Activation receipt already exists');
  const backup = `${target}.before-${randomUUID()}`, temporary = `${target}.stage-${randomUUID()}`;
  const hadPrevious = existsSync(target) || (() => { try { return lstatSync(target).isSymbolicLink(); } catch { return false; } })();
  // Build the complete replacement beside the destination before moving the old slot.
  if (mode === 'copy') {
    try {
      cpSync(staged.packageDirectory, temporary, { recursive: true, dereference: false, verbatimSymlinks: true });
      const dependencyRoot = join(resolve(stage), 'node_modules');
      cpSync(dependencyRoot, join(temporary, 'node_modules'), { recursive: true, dereference: false, verbatimSymlinks: true,
        filter: path => { const rel = relative(dependencyRoot, path).split(sep).join('/'); return !rel || withoutOwnPackage(rel); } });
      verifyInstalledPackage(temporary);
      verifyDependencies(join(temporary, 'node_modules'), json(join(temporary, 'package.json')));
    } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error; }
  }
  if (hadPrevious) renameSync(target, backup);
  try {
    if (mode === 'copy') renameSync(temporary, target);
    else symlinkSync(staged.packageDirectory, target, 'dir');
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    const receipt = { schemaVersion: 1, activatedAt: new Date().toISOString(), releaseId: staged.releaseId, activationMode: mode,
      target, previous: hadPrevious ? backup : null, installedPackage: staged.packageDirectory,
      packageInventorySha256: staged.packageInventorySha256,
      installedInventorySha256: inventoryHash(fileInventory(target)),
      dependenciesInventorySha256: staged.dependenciesInventorySha256,
      nativePeers: mode === 'copy' ? 'Provided by the destination host/profile; excluded from the frozen runtime dependency image' : undefined };
    writeJSON(receiptPath, receipt); return receipt;
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true }); rmSync(target, { recursive: true, force: true });
    if (hadPrevious) renameSync(backup, target); throw error;
  }
}
export function rollbackActivation(receiptPath) {
  const receipt = json(resolve(receiptPath));
  const mode = receipt.activationMode ?? 'symlink';
  if (mode === 'copy') {
    assert.ok(lstatSync(receipt.target).isDirectory() && !lstatSync(receipt.target).isSymbolicLink(), 'Active package changed since deployment; refusing rollback');
    assert.equal(inventoryHash(fileInventory(receipt.target)), receipt.installedInventorySha256, 'Active installation contents changed since deployment; refusing rollback');
  } else {
    assert.ok(lstatSync(receipt.target).isSymbolicLink() && readlinkSync(receipt.target) === receipt.installedPackage, 'Active package changed since deployment; refusing rollback');
    if (receipt.installedInventorySha256) assert.equal(inventoryHash(fileInventory(receipt.target)), receipt.installedInventorySha256, 'Active installation contents changed since deployment; refusing rollback');
  }
  if (receipt.previous) assert.ok(existsSync(receipt.previous), 'Previous package is missing');
  if (mode === 'copy') rmSync(receipt.target, { recursive: true });
  else unlinkSync(receipt.target);
  if (receipt.previous) renameSync(receipt.previous, receipt.target);
  writeJSON(`${resolve(receiptPath)}.rollback.json`, { rolledBackAt: new Date().toISOString(), releaseId: receipt.releaseId, activationMode: mode, target: receipt.target, previous: receipt.previous });
  return { rolledBack: true, target: receipt.target };
}

export const environments = ['dev', 'test'];
/**
 * Fixed dev/test environments: <base>/<env>/runtime is replaced in place and no per-deploy release directory is kept.
 * Reuses capture/stage/verify through a scratch directory. Caller stops the host first and restarts it afterwards.
 * Version pinning lives in Git, not in local snapshots.
 */
export function deployEnvironment({ env, root, base = join(homedir(), '.local/share/1agents/a2a-gateway'), dependencyRoot, desktopProfile = false, desktopProfileDir }) {
  assert.ok(environments.includes(env), `Environment must be one of ${environments.join(', ')}`);
  root = resolve(root); base = resolve(base);
  const target = join(base, env, 'runtime');
  dependencyRoot = resolve(dependencyRoot ?? join(target, 'node_modules'));
  assert.ok(existsSync(dependencyRoot), `Missing dependency image ${dependencyRoot}; pass --dependency-root on the first deploy`);
  mkdirSync(join(base, env), { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(base, env, '.deploy-'));
  try {
    const release = join(scratch, 'release'), stage = join(scratch, 'stage'), previous = join(scratch, 'previous');
    const manifest = captureRelease({ root, output: release, dependencyRoot });
    stageRelease({ release, target: stage });
    verifyStage(stage);
    if (existsSync(target)) renameSync(target, previous);
    try { renameSync(stage, target); } catch (error) { if (existsSync(previous)) renameSync(previous, target); throw error; }
    rmSync(join(target, 'deployment-receipt.json'), { force: true }); // points at the scratch release, which is deleted below
    if (env === 'test') { // stable entry used by the launchd service
      const link = join(base, 'current.new'); rmSync(link, { force: true });
      symlinkSync(target, link, 'dir'); renameSync(link, join(base, 'current'));
    }
    const result = { env, target, releaseId: manifest.releaseId, packageSha256: manifest.package.sha256, dirty: manifest.source.dirty };
    if (desktopProfile) {
      const capturedArchive = join(release, manifest.package.filename);
      result.desktopProfile = syncDesktopProfile({
        root,
        archivePath: capturedArchive,
        expectedSha256: manifest.package.sha256,
        ...(desktopProfileDir ? { desktopProfileDir } : {}),
      });
    }
    return result;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export const DEFAULT_DESKTOP_PROFILE_DIR = join(homedir(), '.dsh/profiles/desktop');
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:36814';
export const DEFAULT_DESKTOP_URL = 'http://127.0.0.1:3470';
export const DEFAULT_ACP_SERVICE_URL = 'http://127.0.0.1:36812';
// The shared `acp-service` daemon that serves :36812 is a long-lived, user-facing process with
// its own uptime invariant. Gateway deployment restarts must never target it, so any label that
// resolves to this daemon is rejected fail-closed (see assertRestartTargetAllowed).
export const PROTECTED_DAEMON_LABELS = new Set(['com.1agents.acp-service']);
export const DEFAULT_LIVE_CSS_PATH = '/workbench/ui/app.css';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const BOOLEAN_FLAGS = new Set(['desktopProfile', 'skipLiveCheck', 'strict']);
const COMMAND_FLAGS = {
  capture: new Set(['root', 'output', 'dependencyRoot']),
  stage: new Set(['release', 'target']),
  verify: new Set(['target']),
  'verify-release': new Set(['release']),
  activate: new Set(['stage', 'target', 'receiptPath', 'mode']),
  deploy: new Set(['env', 'root', 'base', 'dependencyRoot', 'desktopProfile', 'desktopProfileDir', 'gatewayUrl', 'desktopUrl', 'skipLiveCheck', 'desktopTokenEnv', 'gatewayTokenEnv']),
  'sync-desktop': new Set(['root', 'desktopProfileDir', 'gatewayUrl', 'desktopUrl', 'skipLiveCheck', 'desktopTokenEnv', 'gatewayTokenEnv']),
  'verify-live-css': new Set(['gatewayUrl', 'desktopUrl', 'skipLiveCheck', 'desktopTokenEnv', 'gatewayTokenEnv']),
  'check-drain': new Set(['gatewayUrl', 'strict']),
  'check-acp-uptime': new Set(['serviceUrl', 'beforeUptime']),
  'check-restart-target': new Set(['label']),
  rollback: new Set(['receiptPath']),
};

/** Locate the exact release tarball matching packages/service/package.json version. Never wildcard-scan release/. */
export function resolveReleaseTarball(root) {
  root = resolve(root);
  const manifestPath = join(root, 'packages/service/package.json');
  assert.ok(existsSync(manifestPath), `Missing service package manifest: ${manifestPath}`);
  const sourceManifest = json(manifestPath);
  assert.equal(sourceManifest.name, ownPackage, `Unexpected service package name: ${sourceManifest.name}`);
  assert.ok(typeof sourceManifest.version === 'string' && SEMVER_RE.test(sourceManifest.version), `Invalid service package version: ${String(sourceManifest.version)}`);
  const filename = `${sourceManifest.name.replace('@', '').replace('/', '-')}-${sourceManifest.version}.tgz`;
  assert.equal(basename(filename), filename, `Unsafe tarball filename: ${filename}`);
  const archivePath = join(root, 'release', filename);
  assert.ok(existsSync(archivePath), `Missing exact release tarball for ${sourceManifest.name}@${sourceManifest.version}: ${archivePath}`);
  const stat = lstatSync(archivePath);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), `Release tarball must be a regular file: ${archivePath}`);
  const archiveSha256 = sha256(readFileSync(archivePath));
  const receiptPath = join(root, 'release', 'service-manifest.json');
  if (existsSync(receiptPath)) {
    const receipt = json(receiptPath);
    assert.equal(receipt.filename, filename, `Release receipt filename ${receipt.filename} does not match expected ${filename}`);
    assert.equal(receipt.sha256, archiveSha256, `Release receipt checksum mismatch for ${filename}`);
    if (typeof receipt.sha === 'string' && existsSync(join(root, '.git'))) {
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      assert.equal(receipt.sha, head, `Release artifact belongs to commit ${receipt.sha}, not HEAD ${head}; re-run pnpm run pack`);
    }
  }
  return { name: sourceManifest.name, version: sourceManifest.version, filename, archivePath, sha256: archiveSha256 };
}

/**
 * Atomically sync the exact-version release tarball and extracted package into a DSH Desktop profile,
 * preserving any existing nested node_modules inside a real directory node_modules/@1agents/acp-service/node_modules.
 * Fails closed on symlinked package targets (never mutates directories outside the profile) and rolls back both
 * local/packages/<tgz> and node_modules/@1agents/acp-service on any error.
 */
export function syncDesktopProfile({ root, desktopProfileDir = DEFAULT_DESKTOP_PROFILE_DIR, archivePath, expectedSha256, hooks = {} }) {
  root = resolve(root);
  let releaseTarball;
  if (archivePath) {
    const manifestPath = join(root, 'packages/service/package.json');
    assert.ok(existsSync(manifestPath), `Missing service package manifest: ${manifestPath}`);
    const sourceManifest = json(manifestPath);
    assert.equal(sourceManifest.name, ownPackage, `Unexpected service package name: ${sourceManifest.name}`);
    assert.ok(typeof sourceManifest.version === 'string' && SEMVER_RE.test(sourceManifest.version), `Invalid service package version: ${String(sourceManifest.version)}`);
    const filename = `${sourceManifest.name.replace('@', '').replace('/', '-')}-${sourceManifest.version}.tgz`;
    const resolvedArchive = resolve(archivePath);
    assert.ok(existsSync(resolvedArchive), `Missing release tarball: ${resolvedArchive}`);
    const stat = lstatSync(resolvedArchive);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `Release tarball must be a regular file: ${resolvedArchive}`);
    const actualSha256 = sha256(readFileSync(resolvedArchive));
    if (expectedSha256) assert.equal(actualSha256, expectedSha256, 'Captured release tarball checksum mismatch');
    releaseTarball = { name: sourceManifest.name, version: sourceManifest.version, filename, archivePath: resolvedArchive, sha256: actualSha256 };
  } else {
    releaseTarball = resolveReleaseTarball(root);
  }

  desktopProfileDir = resolve(desktopProfileDir);
  const packagesDir = join(desktopProfileDir, 'local', 'packages');
  const scopeDir = join(desktopProfileDir, 'node_modules', '@1agents');
  const targetTarball = join(packagesDir, releaseTarball.filename);
  const targetPackageDir = join(scopeDir, 'acp-service');

  // Fail closed before creating or moving anything if existing target is a symlink or non-directory,
  // or if its nested node_modules is a symlink that could escape desktopProfileDir.
  const existingTargetStat = lstatOrNull(targetPackageDir);
  if (existingTargetStat) {
    assert.ok(!existingTargetStat.isSymbolicLink(), `Refusing to sync over symlinked package slot: ${targetPackageDir}`);
    assert.ok(existingTargetStat.isDirectory(), `Expected package slot to be a directory: ${targetPackageDir}`);
    const existingNestedStat = lstatOrNull(join(targetPackageDir, 'node_modules'));
    if (existingNestedStat) {
      assert.ok(!existingNestedStat.isSymbolicLink() && existingNestedStat.isDirectory(), `Refusing to relocate non-directory/symlinked nested node_modules: ${join(targetPackageDir, 'node_modules')}`);
    }
  }
  const existingTarballStat = lstatOrNull(targetTarball);
  if (existingTarballStat) {
    assert.ok(!existingTarballStat.isSymbolicLink() && existingTarballStat.isFile(), `Refusing to overwrite non-regular tarball slot: ${targetTarball}`);
  }
  // The desktop profile's own package.json may also pin the acp-service tarball. Validate it as
  // a regular file before any mutation; a symlinked or unreadable manifest fails closed.
  const desktopProfilePackageJsonPath = join(desktopProfileDir, 'package.json');
  const desktopProfilePackageJsonStat = lstatOrNull(desktopProfilePackageJsonPath);
  let desktopProfilePackageJson = null;
  if (desktopProfilePackageJsonStat) {
    assert.ok(!desktopProfilePackageJsonStat.isSymbolicLink(), `Refusing to update symlinked desktop profile package.json: ${desktopProfilePackageJsonPath}`);
    assert.ok(desktopProfilePackageJsonStat.isFile(), `Expected desktop profile package.json to be a regular file: ${desktopProfilePackageJsonPath}`);
    let parsed;
    try { parsed = JSON.parse(readFileSync(desktopProfilePackageJsonPath, 'utf8')); }
    catch (error) { throw new Error(`Invalid desktop profile package.json at ${desktopProfilePackageJsonPath}: ${error.message}`); }
    // The profile manifest is authoritative for the tarball pin, so an unexpected shape must never
    // degrade into `packageJsonUpdated: false` (that would silently leave a stale tarball reference).
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid desktop profile package.json at ${desktopProfilePackageJsonPath}: expected a JSON object`);
    }
    if (parsed.dependencies !== undefined && !isPlainObject(parsed.dependencies)) {
      throw new Error(`Invalid desktop profile package.json dependencies at ${desktopProfilePackageJsonPath}: expected a JSON object`);
    }
    const dependencies = parsed.dependencies;
    if (dependencies && Object.hasOwn(dependencies, ownPackage)) {
      const current = dependencies[ownPackage];
      const nextDependency = typeof current === 'string' && current.startsWith('file:./') ? `file:./local/packages/${releaseTarball.filename}`
        : typeof current === 'string' && current.startsWith('file:local/') ? `file:local/packages/${releaseTarball.filename}`
          : typeof current === 'string' && current.startsWith('file:/') ? `file:${targetTarball}`
            : `file:./local/packages/${releaseTarball.filename}`;
      dependencies[ownPackage] = nextDependency;
      desktopProfilePackageJson = { nextText: `${JSON.stringify(parsed, null, 2)}\n`, nextDependency, mode: desktopProfilePackageJsonStat.mode & 0o7777 };
    }
  }

  mkdirSync(packagesDir, { recursive: true });
  mkdirSync(scopeDir, { recursive: true });

  const txId = randomUUID();
  const stagedTarball = join(packagesDir, `.${releaseTarball.filename}.tmp-${txId}`);
  const stageExtractDir = join(scopeDir, `.acp-service-stage-${txId}`);
  const backupTarball = join(packagesDir, `.${releaseTarball.filename}.bak-${txId}`);
  const backupPackageDir = join(scopeDir, `.acp-service-bak-${txId}`);
  const profilePackageJsonTemp = join(desktopProfileDir, `.package.json.tmp-${txId}`);
  const profilePackageJsonBackup = join(desktopProfileDir, `.package.json.bak-${txId}`);

  // Phase 1: non-destructive staging and strict manifest/version/inventory/dependency validation.
  let stagedPackageDir;
  let resolvedDependencies;
  try {
    cpSync(releaseTarball.archivePath, stagedTarball, { dereference: false });
    assert.equal(sha256(readFileSync(stagedTarball)), releaseTarball.sha256, 'Staged release tarball checksum mismatch');
    tarExtract(stagedTarball, stageExtractDir);
    stagedPackageDir = join(stageExtractDir, 'package');
    assert.ok(existsSync(stagedPackageDir) && lstatSync(stagedPackageDir).isDirectory() && !lstatSync(stagedPackageDir).isSymbolicLink(), 'Release tarball is missing package/ directory');
    assert.ok(!existsSync(join(stagedPackageDir, 'node_modules')), 'Release tarball must not bundle nested node_modules');
    const manifestPath = join(stagedPackageDir, 'package.json');
    assert.ok(existsSync(manifestPath) && lstatSync(manifestPath).isFile() && !lstatSync(manifestPath).isSymbolicLink(), 'Release tarball is missing regular package/package.json');
    fileInventory(stagedPackageDir); // Reject external symlinks or unsupported filesystem entries.
    const packedManifest = verifyInstalledPackage(stagedPackageDir);
    assert.equal(packedManifest.version, releaseTarball.version, `Tarball package.json version ${packedManifest.version} does not match expected ${releaseTarball.version}`);
    // Validate that every runtime dependency declared by the new tarball resolves to a compatible
    // version in the desktop profile's resolution chain (existing nested node_modules -> profile node_modules)
    // BEFORE swapping the live slot, preventing silent runtime import failures after restart.
    resolvedDependencies = verifyResolvedDependencies(
      [join(targetPackageDir, 'node_modules'), join(desktopProfileDir, 'node_modules')],
      packedManifest,
    );
    if (desktopProfilePackageJson) {
      writeFileSync(profilePackageJsonTemp, desktopProfilePackageJson.nextText, { mode: desktopProfilePackageJson.mode });
      chmodSync(profilePackageJsonTemp, desktopProfilePackageJson.mode);
    }
  } catch (error) {
    rmSync(stagedTarball, { force: true });
    rmSync(stageExtractDir, { recursive: true, force: true });
    rmSync(profilePackageJsonTemp, { force: true });
    throw error;
  }

  // Phase 2: atomic swap with strictly reverse-order rollback on any error.
  let tarballBackedUp = false, tarballSwapped = false;
  let packageBackedUp = false, packageSwapped = false, nestedModulesMoved = false;
  let packageJsonBackedUp = false, packageJsonSwapped = false;
  try {
    if (lstatOrNull(targetTarball)) { renameSync(targetTarball, backupTarball); tarballBackedUp = true; }
    renameSync(stagedTarball, targetTarball);
    tarballSwapped = true;

    if (desktopProfilePackageJson) {
      renameSync(desktopProfilePackageJsonPath, profilePackageJsonBackup);
      packageJsonBackedUp = true;
      renameSync(profilePackageJsonTemp, desktopProfilePackageJsonPath);
      packageJsonSwapped = true;
    }

    if (lstatOrNull(targetPackageDir)) { renameSync(targetPackageDir, backupPackageDir); packageBackedUp = true; }
    const backupNestedModules = join(backupPackageDir, 'node_modules');
    const stagedNestedModules = join(stagedPackageDir, 'node_modules');
    if (packageBackedUp && lstatOrNull(backupNestedModules)) {
      renameSync(backupNestedModules, stagedNestedModules);
      nestedModulesMoved = true;
    }
    hooks.beforePackageSwap?.({ targetTarball, stagedPackageDir, targetPackageDir, backupPackageDir });
    renameSync(stagedPackageDir, targetPackageDir);
    packageSwapped = true;
  } catch (error) {
    const safe = fn => { try { fn(); } catch { /* best-effort rollback step */ } };
    const stagedNestedModules = join(stagedPackageDir, 'node_modules');
    const targetNestedModules = join(targetPackageDir, 'node_modules');
    const backupNestedModules = join(backupPackageDir, 'node_modules');
    // Undo in the exact reverse of the forward order: nested node_modules -> package directory ->
    // package.json -> tarball. Each step is skipped when its forward step never ran, and the
    // preserved nested node_modules is always rescued before the swapped slot is removed.
    if (nestedModulesMoved) {
      const rescueFrom = packageSwapped ? targetNestedModules : stagedNestedModules;
      if (lstatOrNull(rescueFrom)) safe(() => renameSync(rescueFrom, backupNestedModules));
    }
    if (packageSwapped) safe(() => rmSync(targetPackageDir, { recursive: true, force: true }));
    if (packageBackedUp && lstatOrNull(backupPackageDir)) {
      safe(() => rmSync(targetPackageDir, { recursive: true, force: true }));
      safe(() => renameSync(backupPackageDir, targetPackageDir));
    }
    if (packageJsonSwapped) safe(() => rmSync(desktopProfilePackageJsonPath, { force: true }));
    if (packageJsonBackedUp && lstatOrNull(profilePackageJsonBackup)) safe(() => renameSync(profilePackageJsonBackup, desktopProfilePackageJsonPath));
    if (tarballSwapped) safe(() => rmSync(targetTarball, { force: true }));
    if (tarballBackedUp && lstatOrNull(backupTarball)) safe(() => renameSync(backupTarball, targetTarball));
    // Remove every temporary artifact this transaction may have left behind. Backups are not
    // removed here: a successful restore renames them away, and a failed restore must keep them.
    safe(() => rmSync(profilePackageJsonTemp, { force: true }));
    safe(() => rmSync(stagedTarball, { force: true }));
    safe(() => rmSync(stageExtractDir, { recursive: true, force: true }));
    throw error;
  }

  // Phase 3: cleanup backup and staging directories after both swaps succeeded.
  rmSync(stageExtractDir, { recursive: true, force: true });
  if (packageBackedUp) rmSync(backupPackageDir, { recursive: true, force: true });
  if (tarballBackedUp) rmSync(backupTarball, { force: true });
  if (packageJsonBackedUp) rmSync(profilePackageJsonBackup, { force: true });
  rmSync(profilePackageJsonTemp, { force: true });

  return {
    name: releaseTarball.name,
    version: releaseTarball.version,
    filename: releaseTarball.filename,
    archiveSha256: releaseTarball.sha256,
    desktopProfileDir,
    tarballPath: targetTarball,
    packageDirectory: targetPackageDir,
    preservedNestedNodeModules: nestedModulesMoved,
    resolvedDependencies,
    packageJsonUpdated: packageJsonSwapped,
    ...(packageJsonSwapped ? { packageJsonDependency: desktopProfilePackageJson.nextDependency } : {}),
  };
}

const LIVE_CSS_TOKEN_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Resolve optional auth headers for one live-CSS endpoint. Explicit header objects are passed
 * through; a token environment variable name is validated and its value read from process.env
 * (never a literal CLI token, which would show up in the process list). The resolved token is
 * never returned in diagnostics.
 */
function liveCssAuthHeaders(label, headers, tokenEnv) {
  if (headers !== undefined) assert.ok(headers && typeof headers === 'object' && !Array.isArray(headers), `${label}Headers must be a plain object`);
  const resolved = { ...(headers ?? {}) };
  if (tokenEnv !== undefined) {
    assert.ok(typeof tokenEnv === 'string' && LIVE_CSS_TOKEN_ENV_NAME.test(tokenEnv), `Invalid ${label} token environment variable name: ${JSON.stringify(tokenEnv)}`);
    const token = process.env[tokenEnv];
    assert.ok(typeof token === 'string' && token.length > 0, `Missing environment variable ${tokenEnv} for ${label} CSS authentication`);
    resolved.Authorization = `Bearer ${token}`;
  }
  return resolved;
}

/** Verify byte-for-byte equality of /workbench/ui/app.css between a2a-gateway (36814) and DSH Desktop (3470). */
export async function verifyLiveCssSync({
  gatewayUrl = DEFAULT_GATEWAY_URL,
  desktopUrl = DEFAULT_DESKTOP_URL,
  cssPath = DEFAULT_LIVE_CSS_PATH,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  desktopHeaders,
  gatewayHeaders,
  desktopTokenEnv,
  gatewayTokenEnv,
} = {}) {
  assert.equal(typeof fetchImpl, 'function', 'fetch implementation is required');
  const gatewayAuthHeaders = liveCssAuthHeaders('gateway', gatewayHeaders, gatewayTokenEnv);
  const desktopAuthHeaders = liveCssAuthHeaders('desktop', desktopHeaders, desktopTokenEnv);
  const authHint = label => `; authentication required (DSH 0.3+) — pass --${label}-url <auth-proxy-url>, --${label}-token-env <ENV_VAR>, or --skip-live-check`;
  const fetchAsset = async (label, baseUrl) => {
    const url = new URL(cssPath, baseUrl).href;
    let status, bytes;
    try {
      const headers = label === 'gateway' ? gatewayAuthHeaders : desktopAuthHeaders;
      const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), ...(Object.keys(headers).length ? { headers } : {}) });
      status = response.status;
      if (status !== 200) throw new Error(`Unexpected HTTP status from ${label} CSS at ${url}: ${status}${status === 401 || status === 403 ? authHint(label) : ''}`);
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith('Unexpected HTTP status from ')) throw error;
      throw new Error(`Failed to fetch ${label} CSS at ${url}: ${msg}`);
    }
    assert.ok(bytes.length > 0, `Empty CSS response from ${label} at ${url}`);
    return { url, status, bytes, byteLength: bytes.length, sha256: sha256(bytes) };
  };

  const [gatewayResult, desktopResult] = await Promise.allSettled([
    fetchAsset('gateway', gatewayUrl),
    fetchAsset('desktop', desktopUrl),
  ]);
  const failures = [gatewayResult, desktopResult].filter(item => item.status === 'rejected').map(item => item.reason instanceof Error ? item.reason.message : String(item.reason));
  if (failures.length) throw new Error(`Live CSS sync verification failed: ${failures.join('; ')}`);

  const gateway = gatewayResult.value, desktop = desktopResult.value;
  if (Buffer.compare(gateway.bytes, desktop.bytes) !== 0) {
    throw new Error(
      `Live CSS byte mismatch for ${cssPath}: gateway (${gateway.url}) ${gateway.byteLength} bytes sha256=${gateway.sha256} !== desktop (${desktop.url}) ${desktop.byteLength} bytes sha256=${desktop.sha256}`,
    );
  }
  return {
    cssPath,
    matched: true,
    byteLength: gateway.byteLength,
    sha256: gateway.sha256,
    gateway: { url: gateway.url, status: gateway.status, byteLength: gateway.byteLength, sha256: gateway.sha256 },
    desktop: { url: desktop.url, status: desktop.status, byteLength: desktop.byteLength, sha256: desktop.sha256 },
  };
}

/**
 * Fail-closed guard: the shared :36812 `acp-service` daemon must never be restarted by a gateway
 * deployment step. `local-deployment.mjs` itself never runs `launchctl`; external deploy/ops scripts
 * call this (or the `check-restart-target` CLI) as a real gate before `launchctl kickstart`.
 *
 * The label is normalized by splitting on `/`, trimming every segment and dropping empty segments, so
 * delimiter/whitespace/case tricks cannot smuggle the protected daemon past the check. Throws when the
 * cleaned label is empty or when its last segment (case-insensitive) names a protected daemon, e.g.
 * `com.1agents.acp-service`, `com.1agents.acp-service/`, `com.1agents.acp-service//`,
 * `gui/502/ com.1agents.acp-service`, `COM.1AGENTS.ACP-SERVICE`, `com.1agents.ACP-service`.
 * Returns the cleaned, trimmed label (`segments.join('/')`) when it is safe to restart.
 */
export function assertRestartTargetAllowed(label) {
  const segments = String(label ?? '').split('/').map(segment => segment.trim()).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Restart target label is empty; :36812 shared `acp-service` daemon is excluded from gateway deployment restarts');
  }
  const normalized = segments.join('/');
  const lastSegment = segments[segments.length - 1].toLowerCase();
  const isProtected = [...PROTECTED_DAEMON_LABELS].some(protectedLabel => protectedLabel.toLowerCase() === lastSegment);
  if (isProtected) {
    throw new Error(`Refusing to restart "${normalized}"; :36812 shared \`acp-service\` daemon is excluded from gateway deployment restarts`);
  }
  return normalized;
}

const healthUrl = baseUrl => new URL('/health', baseUrl).href;
const describeError = error => (error instanceof Error ? error.message : String(error));

async function fetchHealthJSON(label, baseUrl, fetchImpl) {
  assert.equal(typeof fetchImpl, 'function', 'fetch implementation is required');
  const url = healthUrl(baseUrl);
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  } catch (error) {
    throw new Error(`Failed to fetch ${label} health at ${url}: ${describeError(error)}`);
  }
  if (response.status !== 200) {
    throw new Error(`Unexpected HTTP status from ${label} health at ${url}: ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${label} health at ${url} is not valid JSON: ${describeError(error)}`);
  }
}

/**
 * Purely observational drain check for the a2a gateway `/health`. The real gateway nests delivery
 * counters under `sessionDeliveryStats` (see `SessionDeliveryManager.summary()` in
 * `packages/service/src/a2a/session-delivery.ts`), so this reads that shape — never the top level.
 *
 * Strict fail-closed semantics: a gateway is "drained" only when it reports `status === 'ok'`,
 * `sessionDelivery === 'ok'`, a finite non-negative `deliveries.pending` that is 0, finite
 * non-negative `blockedTargets`/`blockedOrigins` that are 0, and — only when `subscriberDeliveries`
 * is present — a finite non-negative `subscriberDeliveries.pending` that is 0. A missing/garbled
 * required counter is treated as NOT drained (never silently assumed to be 0). Never throws on a
 * "not drained" observation unless `strict: true`.
 *
 * The returned object only exposes de-identified scalar fields; the full `health` body is dropped so
 * that identifiers under `sessions.inputRequiredAlerts` (e.g. `sessionId`/`contextId`) can never leak
 * to `check-drain` stdout.
 */
export async function checkGatewayDrain({ gatewayUrl = DEFAULT_GATEWAY_URL, fetchImpl = globalThis.fetch, strict = false } = {}) {
  const health = await fetchHealthJSON('gateway', gatewayUrl, fetchImpl);
  const reasons = [];
  if (health?.status !== 'ok') reasons.push(`status=${JSON.stringify(health?.status)}`);
  if (health?.sessionDelivery !== 'ok') reasons.push(`sessionDelivery=${JSON.stringify(health?.sessionDelivery)}`);

  const isCount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const stats = health?.sessionDeliveryStats;

  const pending = stats?.deliveries?.pending;
  if (!isCount(pending)) reasons.push(`pending=${JSON.stringify(pending)}`);
  else if (pending > 0) reasons.push(`pending=${pending}`);

  const blockedTargets = stats?.blockedTargets;
  if (!isCount(blockedTargets)) reasons.push(`blockedTargets=${JSON.stringify(blockedTargets)}`);
  else if (blockedTargets > 0) reasons.push(`blockedTargets=${blockedTargets}`);

  const blockedOrigins = stats?.blockedOrigins;
  if (!isCount(blockedOrigins)) reasons.push(`blockedOrigins=${JSON.stringify(blockedOrigins)}`);
  else if (blockedOrigins > 0) reasons.push(`blockedOrigins=${blockedOrigins}`);

  const subscriberDeliveries = stats?.subscriberDeliveries;
  let subscriberPending;
  if (subscriberDeliveries !== undefined) {
    subscriberPending = subscriberDeliveries?.pending;
    if (!isCount(subscriberPending)) reasons.push(`subscriberPending=${JSON.stringify(subscriberPending)}`);
    else if (subscriberPending > 0) reasons.push(`subscriberPending=${subscriberPending}`);
  }

  const drained = reasons.length === 0;
  const result = {
    drained,
    reasons,
    status: health?.status ?? null,
    sessionDelivery: health?.sessionDelivery ?? null,
    pending,
    subscriberPending,
    blockedTargets,
    blockedOrigins,
  };
  if (strict && !drained) throw new Error(`Gateway is not drained: ${reasons.join('; ')}`);
  return result;
}

/**
 * Fail-closed uptime-invariant check for the shared :36812 `acp-service` daemon. Reads `/health`,
 * requires `status === 'ok'` and a finite non-negative `uptime`, then compares against `beforeUptime`.
 *
 * When `beforeUptime` is supplied it MUST already be a finite non-negative number: any other value
 * (NaN, Infinity, null, `"500"`, -1, ...) throws immediately — a caller-supplied baseline is never
 * silently dropped into an `ok: true` result. Only `beforeUptime === undefined` skips the regression
 * comparison. `baselineValidated` is `true` when a baseline was supplied and passed, else `false`.
 */
export async function assertServiceUptimePreserved({ serviceUrl = DEFAULT_ACP_SERVICE_URL, beforeUptime, fetchImpl = globalThis.fetch } = {}) {
  if (beforeUptime !== undefined && !(typeof beforeUptime === 'number' && Number.isFinite(beforeUptime) && beforeUptime >= 0)) {
    throw new Error(`Invalid beforeUptime: ${JSON.stringify(beforeUptime)}; expected a finite non-negative number of seconds`);
  }
  const health = await fetchHealthJSON('acp-service', serviceUrl, fetchImpl);
  if (health?.status !== 'ok') {
    throw new Error(`acp-service health status is not ok: ${JSON.stringify(health?.status)}`);
  }
  const afterUptime = health?.uptime;
  if (!(typeof afterUptime === 'number' && Number.isFinite(afterUptime) && afterUptime >= 0)) {
    throw new Error(`acp-service reported an invalid uptime: ${JSON.stringify(afterUptime)}`);
  }
  const baselineValidated = beforeUptime !== undefined;
  if (baselineValidated && afterUptime < beforeUptime) {
    throw new Error(`:36812 \`acp-service\` restarted unexpectedly: uptime regressed from ${beforeUptime}s to ${afterUptime}s`);
  }
  return {
    ok: true,
    serviceUrl,
    beforeUptime,
    afterUptime,
    deltaSeconds: baselineValidated ? afterUptime - beforeUptime : null,
    baselineValidated,
  };
}

export function parseCliArgs(argv) {
  const [command, ...args] = argv, options = {};
  const allowed = COMMAND_FLAGS[command];
  assert.ok(allowed, 'Use capture, stage, verify, verify-release, activate, deploy, sync-desktop, verify-live-css, check-drain, check-acp-uptime, check-restart-target or rollback');
  for (let i = 0; i < args.length; ) {
    const token = args[i];
    assert.ok(token.startsWith('--') && token.length > 2, `Expected --flag, got ${token}`);
    const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    assert.ok(allowed.has(key), `Unknown option --${token.slice(2)} for ${command}`);
    if (BOOLEAN_FLAGS.has(key)) {
      options[key] = true;
      i += 1;
    } else {
      assert.ok(i + 1 < args.length && args[i + 1].length > 0 && !args[i + 1].startsWith('--'), `Expected --${token.slice(2)} value`);
      options[key] = args[i + 1];
      i += 2;
    }
  }
  return { command, options };
}

async function main() {
  const { command, options } = parseCliArgs(process.argv.slice(2));
  const required = names => { for (const name of names) assert.ok(options[name], `Missing --${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`); };
  const liveCssOptions = () => ({
    ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
    ...(options.desktopUrl ? { desktopUrl: options.desktopUrl } : {}),
    ...(options.desktopTokenEnv ? { desktopTokenEnv: options.desktopTokenEnv } : {}),
    ...(options.gatewayTokenEnv ? { gatewayTokenEnv: options.gatewayTokenEnv } : {}),
  });
  let result;
  if (command === 'capture') { required(['root', 'output', 'dependencyRoot']); result = captureRelease(options); }
  else if (command === 'stage') { required(['release', 'target']); result = stageRelease(options); }
  else if (command === 'verify') { required(['target']); result = verifyStage(options.target); }
  else if (command === 'verify-release') { required(['release']); result = { releaseId: verifyRelease(options.release).releaseId, verified: true }; }
  else if (command === 'activate') { required(['stage', 'target', 'receiptPath']); result = activateStage(options); }
  else if (command === 'deploy') {
    required(['env', 'root']);
    result = deployEnvironment(options);
    if (options.desktopProfile) {
      const liveCssCheck = options.skipLiveCheck
        ? { skipped: true }
        : await verifyLiveCssSync(liveCssOptions());
      result = { ...result, liveCssCheck };
    }
  }
  else if (command === 'sync-desktop') {
    required(['root']);
    const desktopProfile = syncDesktopProfile({ root: options.root, ...(options.desktopProfileDir ? { desktopProfileDir: options.desktopProfileDir } : {}) });
    const liveCssCheck = options.skipLiveCheck
      ? { skipped: true }
      : await verifyLiveCssSync(liveCssOptions());
    result = { desktopProfile, liveCssCheck };
  }
  else if (command === 'verify-live-css') {
    result = options.skipLiveCheck ? { skipped: true } : await verifyLiveCssSync(liveCssOptions());
  }
  else if (command === 'check-drain') {
    result = await checkGatewayDrain({ ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}) });
    console.log(JSON.stringify(result, null, 2));
    // --strict turns a not-drained observation into a non-zero exit (JSON still printed first).
    if (options.strict && !result.drained) process.exitCode = 1;
    return;
  }
  else if (command === 'check-acp-uptime') {
    // Strictly parse an explicit baseline: any illegal value is a fail-closed error, never silently
    // rewritten to `undefined` (which would drop the regressed-lifetime guard).
    let beforeUptime;
    if (options.beforeUptime !== undefined) {
      const raw = String(options.beforeUptime).trim();
      if (!/^\d+(?:\.\d+)?$/.test(raw)) {
        console.error(`Invalid --before-uptime value ${JSON.stringify(options.beforeUptime)}; expected a non-negative number of seconds`);
        process.exitCode = 1;
        return;
      }
      const parsed = Number(raw);
      if (!(Number.isFinite(parsed) && parsed >= 0)) {
        console.error(`Invalid --before-uptime value ${JSON.stringify(options.beforeUptime)}; expected a finite non-negative number of seconds`);
        process.exitCode = 1;
        return;
      }
      beforeUptime = parsed;
    }
    result = await assertServiceUptimePreserved({ ...(options.serviceUrl ? { serviceUrl: options.serviceUrl } : {}), ...(beforeUptime !== undefined ? { beforeUptime } : {}) });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  else if (command === 'check-restart-target') {
    required(['label']);
    // A pass prints the cleaned label with a non-zero-less exit; an unsafe/empty label throws and
    // exits non-zero (fail-closed). External deploy/ops scripts gate `launchctl kickstart` on this.
    result = { label: assertRestartTargetAllowed(options.label), safe: true };
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  else if (command === 'rollback') { required(['receiptPath']); result = rollbackActivation(options.receiptPath); }
  // Inventories can be large; the saved manifest is authoritative.
  console.log(JSON.stringify(command === 'capture' ? { releaseId: result.releaseId, output: resolve(options.output), packageSha256: result.package.sha256, sourceInventorySha256: result.source.inventorySha256, dirty: result.source.dirty } : result, null, 2));
}
// Normalize both sides through realpathSync so invoking this module through a symlinked path (e.g.
// macOS `/tmp` -> `/private/tmp`, or a symlinked worktree) still runs `main()` instead of silently
// exiting 0. Fall back to the plain resolve comparison if a path cannot be resolved.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}
if (invokedDirectly()) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
