/** Include the pure-domain PM package in the service without publishing a separate package. */
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPluginDepsDeclared, pmCopyEntries } from './package-embed.mjs';

export function embedPm(root = resolve(import.meta.dirname, '..')) {
  const pm = join(root, 'packages/pm');
  const service = join(root, 'packages/service');
  const manifest = JSON.parse(readFileSync(join(pm, 'package.json'), 'utf8'));
  const serviceManifest = JSON.parse(readFileSync(join(service, 'package.json'), 'utf8'));
  assertPluginDepsDeclared(manifest, serviceManifest);
  const destination = join(service, 'vendor/pm');
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const entry of pmCopyEntries) cpSync(join(pm, entry), join(destination, entry), { recursive: true });
  console.log(`Embedded pm ${manifest.version} in ${serviceManifest.name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) embedPm();
