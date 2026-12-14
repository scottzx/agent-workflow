#!/usr/bin/env node
/**
 * Reject commits that would reintroduce a Google OAuth client id or secret.
 *
 * The OAuth clients `agy` ships with must arrive through ACP_OAUTH_CLIENTS at runtime;
 * a literal pair in the tree leaks the credential into every clone of the history and
 * makes GitHub refuse the push outright (push protection).
 *
 * Usage:
 *   node scripts/check-oauth-secrets.mjs            # scan staged files (pre-commit)
 *   node scripts/check-oauth-secrets.mjs --all      # scan the working tree
 *   node scripts/check-oauth-secrets.mjs <paths...> # scan specific paths
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** Patterns that only ever match a real OAuth client credential. */
const PATTERNS = [
  { name: 'Google OAuth client id', re: /\b\d{10,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com\b/ },
  { name: 'Google OAuth client secret', re: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/ },
];

/** Files that may legitimately carry the runtime contract without carrying a secret. */
const ALLOW = [/^scripts\/check-oauth-secrets\.mjs$/];

const scan = (label, text) => {
  const hits = [];
  for (const { name, re } of PATTERNS) {
    const match = text.match(re);
    if (match) hits.push({ label, name, sample: match[0].slice(0, 24) + '…' });
  }
  return hits;
};

const list = process.argv.slice(2);
const explicit = list.filter(arg => !arg.startsWith('--'));
const all = list.includes('--all');

let targets;
if (explicit.length > 0) targets = explicit;
else if (all) {
  targets = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
} else {
  targets = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { encoding: 'utf8' })
    .split('\n').filter(Boolean);
}

const findings = [];
for (const file of targets) {
  if (ALLOW.some(re => re.test(file))) continue;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { continue; }
  if (text.includes('\u0000')) continue; // binary
  findings.push(...scan(file, text));
}

if (findings.length === 0) {
  console.log(`[oauth-secrets] ok: ${targets.length} file(s) checked, no client credentials found`);
  process.exit(0);
}

console.error('[oauth-secrets] refusing to continue: Google OAuth client credentials found');
for (const f of findings) console.error(`  ${f.label}: ${f.name} (${f.sample})`);
console.error('\nMove the value out of the tree: pass it at runtime via ACP_OAUTH_CLIENTS.');
console.error('If this commit is already made, rewrite it before pushing.');
process.exit(1);
