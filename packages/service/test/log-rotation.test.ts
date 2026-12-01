import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installDailyLogRotation, pruneExpiredLogs, parseByteCountStrict, resolveLogMaxBytes, DEFAULT_LOG_MAX_BYTES, MIN_LOG_MAX_BYTES } from '../src/log-rotation.js';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'acp-log-rotation-'));
}

test('installDailyLogRotation rotates across midnight and updates symlinks', async () => {
  const dir = makeTmpDir();
  let current = new Date(2026, 10, 25, 23, 59, 0);
  const handle = installDailyLogRotation({
    logDir: dir,
    retainDays: 30,
    now: () => current,
  });

  try {
    console.log('day1-stdout');
    console.error('day1-stderr');

    current = new Date(2026, 10, 26, 0, 1, 0);
    console.log('day2-stdout');
    console.error('day2-stderr');

    await handle.close();

    const day1Out = fs.readFileSync(path.join(dir, 'acp-service-2026-11-25.log'), 'utf8');
    const day1Err = fs.readFileSync(path.join(dir, 'acp-service-2026-11-25.err.log'), 'utf8');
    const day2Out = fs.readFileSync(path.join(dir, 'acp-service-2026-11-26.log'), 'utf8');
    const day2Err = fs.readFileSync(path.join(dir, 'acp-service-2026-11-26.err.log'), 'utf8');

    assert.match(day1Out, /day1-stdout/);
    assert.doesNotMatch(day1Out, /day2-stdout/);
    assert.match(day1Err, /day1-stderr/);
    assert.match(day2Out, /day2-stdout/);
    assert.match(day2Err, /day2-stderr/);

    assert.equal(fs.readlinkSync(path.join(dir, 'acp-service.log')), 'acp-service-2026-11-26.log');
    assert.equal(fs.readlinkSync(path.join(dir, 'acp-service.err.log')), 'acp-service-2026-11-26.err.log');
  } finally {
    await handle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installDailyLogRotation archives pre-existing regular log files and prunes logs >= 30 days old', async () => {
  const dir = makeTmpDir();
  try {
    const legacyOut = path.join(dir, 'acp-service.log');
    fs.writeFileSync(legacyOut, 'legacy-content\n', 'utf8');
    const legacyTime = new Date(2026, 10, 20, 12, 0, 0);
    fs.utimesSync(legacyOut, legacyTime, legacyTime);

    // 30 days old relative to 2026-11-26 -> 2026-10-27 (should be pruned)
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-27.log'), 'expired-30d\n');
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-27.err.log'), 'expired-err-30d\n');
    // 29 days old -> 2026-10-28 (should be retained)
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-28.log'), 'keep-29d\n');

    const handle = installDailyLogRotation({
      logDir: dir,
      retainDays: 30,
      now: () => new Date(2026, 10, 26, 8, 0, 0),
    });
    await handle.close();

    assert.equal(fs.readFileSync(path.join(dir, 'acp-service-2026-11-20.log'), 'utf8'), 'legacy-content\n');
    assert.equal(fs.existsSync(path.join(dir, 'acp-service-2026-10-27.log')), false);
    assert.equal(fs.existsSync(path.join(dir, 'acp-service-2026-10-27.err.log')), false);
    assert.equal(fs.existsSync(path.join(dir, 'acp-service-2026-10-28.log')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneExpiredLogs removes files older than retainDays', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-01.log'), 'old');
    fs.writeFileSync(path.join(dir, 'acp-service-2026-11-25.log'), 'recent');
    const removed = pruneExpiredLogs(dir, 'acp-service', 30, '2026-11-26');
    assert.deepEqual(removed, ['acp-service-2026-10-01.log']);
    assert.equal(fs.existsSync(path.join(dir, 'acp-service-2026-11-25.log')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installDailyLogRotation falls back to stdio instead of crashing when logDir is not writable', () => {
  const dir = makeTmpDir();
  const blockerFile = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blockerFile, 'file');
  const blockedLogDir = path.join(blockerFile, 'logs');
  try {
    const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, '../dist/src/log-rotation.js')).href;
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { installDailyLogRotation } from ${JSON.stringify(moduleUrl)};
         const h = installDailyLogRotation({ logDir: ${JSON.stringify(blockedLogDir)} });
         console.log('fallback-stdout-line');
         console.error('fallback-stderr-line');
         h.closeSync();`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.match(output, /fallback-stdout-line/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installDailyLogRotation flushes all lines synchronously before abrupt process.exit', () => {
  const dir = makeTmpDir();
  try {
    const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, '../dist/src/log-rotation.js')).href;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { installDailyLogRotation } from ${JSON.stringify(moduleUrl)};
         const h = installDailyLogRotation({ logDir: ${JSON.stringify(dir)}, now: () => new Date(2026, 10, 27, 12, 0, 0) });
         process.once('exit', () => h.closeSync());
         for (let i = 0; i < 5000; i++) console.log('line-' + i);
         process.exit(0);`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const content = fs.readFileSync(path.join(dir, 'acp-service-2026-11-27.log'), 'utf8');
    const lines = content.trim().split('\n');
    assert.equal(lines.length, 5000);
    assert.equal(lines[0], 'line-0');
    assert.equal(lines[4999], 'line-4999');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installDailyLogRotation splits a single day into numbered fragments once maxBytes would be exceeded', async () => {
  const dir = makeTmpDir();
  const current = new Date(2026, 11, 1, 10, 0, 0);
  const line = (i: number) => `line-${String(i).padStart(2, '0')}-${'x'.repeat(36)}`;
  const write = (s: string) => `${s}\n`;
  const handle = installDailyLogRotation({ logDir: dir, retainDays: 30, maxBytes: 120, now: () => current });
  try {
    for (let i = 0; i < 12; i += 1) console.log(line(i));
  } finally {
    await handle.close();
  }
  try {
    const names = fs.readdirSync(dir);
    const outFragments = names.filter(name => /^acp-service-2026-12-01(\.\d+)?\.log$/.test(name));
    // Active (unnumbered) file plus at least one numbered fragment.
    assert.ok(outFragments.includes('acp-service-2026-12-01.log'), 'active file must exist');
    assert.ok(outFragments.some(name => /\.1\.log$/.test(name)), 'a .1.log fragment must be produced under maxBytes');
    // Symlink always points at the current active (unnumbered) file, never an archive.
    assert.equal(fs.readlinkSync(path.join(dir, 'acp-service.log')), 'acp-service-2026-12-01.log');
    // No line lost, order preserved: archives (.1,.2,...) sort before the active file lexicographically.
    const ordered = [...outFragments].sort((a, b) => {
      const seq = (name: string): number => {
        const match = /\.(\d+)\.log$/.exec(name);
        return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
      };
      return seq(a) - seq(b);
    });
    const combined = ordered.map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
    const lines = combined.trimEnd().split('\n');
    assert.equal(lines.length, 12);
    assert.deepEqual(lines, Array.from({ length: 12 }, (_, i) => line(i)));
    // No fragment may exceed the cap once a fresh file was started (each line is smaller than maxBytes).
    for (const name of outFragments) {
      assert.ok(fs.statSync(path.join(dir, name)).size <= 120, `${name} must not exceed maxBytes`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installDailyLogRotation writes a single oversized line once without looping or fragmenting', async () => {
  const dir = makeTmpDir();
  const handle = installDailyLogRotation({ logDir: dir, retainDays: 30, maxBytes: 20, now: () => new Date(2026, 11, 1, 9, 0, 0) });
  try {
    console.log('A'.repeat(500));
  } finally {
    await handle.close();
  }
  try {
    assert.equal(fs.readFileSync(path.join(dir, 'acp-service-2026-12-01.log'), 'utf8'), `${'A'.repeat(500)}\n`);
    assert.deepEqual(fs.readdirSync(dir).filter(name => /^acp-service-2026-12-01\.\d+\.log$/.test(name)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneExpiredLogs removes expired same-day numbered fragments, including .err fragments', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-01.1.log'), 'old split');
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-01.err.log'), 'old err');
    fs.writeFileSync(path.join(dir, 'acp-service-2026-10-01.2.err.log'), 'old err split');
    fs.writeFileSync(path.join(dir, 'acp-service-2026-11-25.1.log'), 'recent split');
    const removed = pruneExpiredLogs(dir, 'acp-service', 30, '2026-11-26');
    assert.deepEqual(removed.sort(), [
      'acp-service-2026-10-01.1.log',
      'acp-service-2026-10-01.2.err.log',
      'acp-service-2026-10-01.err.log',
    ]);
    assert.equal(fs.existsSync(path.join(dir, 'acp-service-2026-11-25.1.log')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installDailyLogRotation keeps pure daily rotation when maxBytes is undefined or non-positive', async () => {
  for (const maxBytes of [undefined, 0, -5, Number.NaN]) {
    const dir = makeTmpDir();
    const current = new Date(2026, 11, 2, 10, 0, 0);
    const handle = installDailyLogRotation({ logDir: dir, retainDays: 30, maxBytes, now: () => current });
    try {
      for (let i = 0; i < 50; i += 1) console.log(`m-${maxBytes ?? 'undef'}-line-${i}-${'y'.repeat(20)}`);
    } finally {
      await handle.close();
    }
    try {
      const fragments = fs.readdirSync(dir).filter(name => /^acp-service-2026-12-02\.\d+\.log$/.test(name));
      assert.deepEqual(fragments, [], `maxBytes=${String(maxBytes)} must not fragment`);
      const content = fs.readFileSync(path.join(dir, 'acp-service-2026-12-02.log'), 'utf8');
      assert.equal(content.trimEnd().split('\n').length, 50);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('parseByteCountStrict accepts only non-negative decimal integers and rejects unit suffixes/signs/exponents', () => {
  assert.equal(DEFAULT_LOG_MAX_BYTES, 50 * 1024 * 1024);
  assert.equal(MIN_LOG_MAX_BYTES, 1024);
  for (const [raw, expected] of [
    ['0', 0],
    ['1024', 1024],
    ['52428800', 52428800],
    ['  2048  ', 2048],
  ] as const) {
    assert.equal(parseByteCountStrict(raw), expected, `expected ${JSON.stringify(raw)} -> ${expected}`);
  }
  // `Number.parseInt` would silently collapse several of these to a tiny value; strict mode rejects them.
  for (const bad of ['50MiB', 'abc', '-1', '1e9', '1.5', '', '   ', 'Infinity', 'NaN', '99999999999999999999', null, undefined, 123]) {
    assert.equal(parseByteCountStrict(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('resolveLogMaxBytes prefers a valid CLI value, then a valid env, and never collapses invalid env to a tiny cap', () => {
  // No flag, no env -> 50 MiB default.
  assert.deepEqual(resolveLogMaxBytes(undefined, undefined), { maxBytes: DEFAULT_LOG_MAX_BYTES });
  assert.deepEqual(resolveLogMaxBytes(undefined, '   '), { maxBytes: DEFAULT_LOG_MAX_BYTES });
  // Valid env: honored (including 0 = disable).
  assert.deepEqual(resolveLogMaxBytes(undefined, '1024'), { maxBytes: 1024 });
  assert.deepEqual(resolveLogMaxBytes(undefined, '0'), { maxBytes: 0 });
  // Valid CLI wins over env.
  assert.deepEqual(resolveLogMaxBytes(4096, '1024'), { maxBytes: 4096 });
  assert.deepEqual(resolveLogMaxBytes(0, '1024'), { maxBytes: 0 });
  // Invalid env never collapses to 1/50 bytes: it warns and falls back to the 50 MiB default.
  for (const badEnv of ['50MiB', '1e9', 'abc', '-1', '500']) {
    const resolved = resolveLogMaxBytes(undefined, badEnv);
    assert.equal(resolved.maxBytes, DEFAULT_LOG_MAX_BYTES, `env ${badEnv} must fall back to default, not collapse`);
    assert.match(resolved.warning ?? '', /invalid ACP_LOG_MAX_BYTES/i, `env ${badEnv} must warn`);
  }
  // An accepted but too-small CLI value is fail-closed.
  assert.throws(() => resolveLogMaxBytes(500, undefined), /expected 0 or an integer >= 1024/);
  assert.throws(() => resolveLogMaxBytes(-1, undefined), /Invalid log max bytes/);
});
