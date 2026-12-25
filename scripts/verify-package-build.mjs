/** Packing validates existing outputs; it must never build or rerun tests. */
import assert from 'node:assert/strict';
import { accessSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertPluginDepsDeclared,
  assertSameFiles,
  assertServiceDeclaresRuntimeDeps,
  expectedDshA2AFiles,
  expectedDshFiles,
  expectedDshPathFenceFiles,
  expectedPmFiles,
  expectedRuntimeFiles,
} from './package-embed.mjs';

/**
 * Extract the YAML block for one `- id: <id>` row so its fields can be checked
 * structurally. The block ends at the next sibling/parent list item (a `-` at the
 * same or lower indent) or a dedent that leaves the row.
 */
export function findPatchRow(patch, id) {
  const lines = patch.split('\n');
  const idPattern = new RegExp(`^\\s*-\\s+id:\\s*${id}\\s*$`);
  const start = lines.findIndex((line) => idPattern.test(line));
  if (start === -1) return undefined;
  const startIndent = lines[start].match(/^\s*/)[0].length;
  const block = [lines[start]];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '') { block.push(line); continue; }
    const indent = line.match(/^\s*/)[0].length;
    if (indent < startIndent) break;
    if (indent === startIndent && /^\s*-/.test(line)) break;
    block.push(line);
  }
  return block.join('\n');
}

export function verifyPackageBuild(root = resolve(import.meta.dirname, '..')) {
  const service = join(root, 'packages/service');
  const manifest = JSON.parse(readFileSync(join(service, 'package.json'), 'utf8'));
  const runtimeManifest = JSON.parse(readFileSync(join(root, 'packages/runtime/package.json'), 'utf8'));
  const pmManifest = JSON.parse(readFileSync(join(root, 'packages/pm/package.json'), 'utf8'));
  const pluginManifest = JSON.parse(readFileSync(join(root, 'packages/dsh-plugin/package.json'), 'utf8'));
  const dshA2AManifest = JSON.parse(readFileSync(join(root, 'packages/dsh-a2a/package.json'), 'utf8'));
  const pathFenceManifest = JSON.parse(readFileSync(join(root, 'packages/dsh-path-fence/package.json'), 'utf8'));
  for (const target of Object.values(manifest.exports).flatMap(value => typeof value === 'string' ? [value] : Object.values(value))) {
    accessSync(join(service, target));
  }
  for (const target of Object.values(manifest.bin)) accessSync(join(service, target));
  for (const target of [
    'vendor/runtime/package.json',
    'vendor/pm/dist/index.js',
    'vendor/dsh/service-worker.js',
    'vendor/dsh-a2a/index.js',
    'vendor/dsh-a2a/cli.js',
    'vendor/dsh-path-fence/index.js',
    'vendor/dsh-path-fence/sandbox-provider.js',
    'dist/workbench-ui/index.html',
    'dist/workbench-ui/app.js',
  ]) {
    accessSync(join(service, target));
  }
  const patch = readFileSync(join(service, manifest.dsh.bundle.patch), 'utf8');
  assert.ok(patch.includes(`name: '${manifest.name}'`), 'DSH patch must load the package root so its client face is discovered');
  assert.ok(patch.includes(`name: '${manifest.name}/dsh-a2a'`), 'DSH patch must declare the embedded dsh-a2a subpath row');
  // The path-fence subpath row must be present under its stable id and enabled,
  // derived from the real package name so a rename cannot silently pass.
  assert.ok(
    patch.includes(`name: '${manifest.name}/path-fence'`),
    'DSH patch must declare the embedded path-fence subpath row',
  );
  const pathFenceRow = findPatchRow(patch, 'oneagents-path-fence');
  assert.ok(pathFenceRow !== undefined, 'DSH patch must declare the path-fence row (id: oneagents-path-fence)');
  assert.ok(
    !/(^|\n)\s*disabled:\s*true\b/.test(pathFenceRow),
    'the path-fence row (id: oneagents-path-fence) must not be disabled: true',
  );
  const client = readFileSync(join(service, manifest.exports['./client']), 'utf8');
  assert.ok(client.includes(`id:"${manifest.name}"`), 'Client registration must match the public package name');
  assert.ok(!manifest.dependencies['@1agents/acp-pm'], 'PM package must be embedded');
  assert.ok(!manifest.dependencies['@1agents/dsh-acp'], 'DSH plugin must be embedded');
  assert.ok(!manifest.dependencies['@1agents/dsh-a2a'], 'DSH A2A plugin must be embedded');
  assert.ok(!manifest.dependencies['@1agents/dsh-path-fence'], 'DSH Path Fence plugin must be embedded');
  assertServiceDeclaresRuntimeDeps(manifest, runtimeManifest);
  assertPluginDepsDeclared(pmManifest, manifest);
  assertPluginDepsDeclared(pluginManifest, manifest);
  assertPluginDepsDeclared(dshA2AManifest, manifest);
  assertPluginDepsDeclared(pathFenceManifest, manifest, { allowZeroDeps: true });
  assertSameFiles(expectedRuntimeFiles(join(root, 'packages/runtime')), join(service, 'vendor/runtime'), 'vendor/runtime');
  assertSameFiles(expectedPmFiles(join(root, 'packages/pm')), join(service, 'vendor/pm'), 'vendor/pm');
  assertSameFiles(expectedDshFiles(join(root, 'packages/dsh-plugin')), join(service, 'vendor/dsh'), 'vendor/dsh');
  assertSameFiles(expectedDshA2AFiles(join(root, 'packages/dsh-a2a')), join(service, 'vendor/dsh-a2a'), 'vendor/dsh-a2a');
  assertSameFiles(expectedDshPathFenceFiles(join(root, 'packages/dsh-path-fence')), join(service, 'vendor/dsh-path-fence'), 'vendor/dsh-path-fence');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) verifyPackageBuild();
