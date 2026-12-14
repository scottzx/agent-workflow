import test from 'node:test';
import assert from 'node:assert/strict';
import { installAcpFileLinks, parseAcpFileLink } from '../src/acp-file-links.js';

test('parseAcpFileLink decodes local paths and DSH line fragments', () => {
  assert.deepEqual(parseAcpFileLink('file:///Users/scott/%E4%B8%AD%E6%96%87/a%20b.md#L4406-L4412'), {
    path: '/Users/scott/中文/a b.md', line: 4406,
  });
  assert.deepEqual(parseAcpFileLink('file:///tmp/readme.md'), { path: '/tmp/readme.md' });
  assert.deepEqual(parseAcpFileLink('file://localhost/tmp/readme.md#L12'), { path: '/tmp/readme.md', line: 12 });
  assert.deepEqual(parseAcpFileLink('file:///C:/Users/scott/a%20b.md#L9'), { path: 'C:/Users/scott/a b.md', line: 9 });
});

test('parseAcpFileLink rejects remote, malformed and non-file URLs', () => {
  for (const href of [
    'https://example.com/a.md',
    '/tmp/a.md',
    'file://server/share/a.md',
    'file:////server/share/a.md',
    'file:///%5C%5Cserver/share/a.md',
    'file:///\\\\server\\share\\a.md',
    'file:///tmp/a.md?download=1',
    'file:///tmp/a.md#section',
    'file:///tmp/a.md#L0',
    'file:///tmp/%E0%A4%A.md',
    'file:///tmp/a%00b.md',
    'file:///',
  ]) assert.equal(parseAcpFileLink(href), undefined, href);
});

function fixture({ preset = 'oneagents-acp-agy2', rows, cwd = '/work', onError, openResource } = {}) {
  const previous = globalThis.document;
  const listeners = new Map();
  const opened = [];
  globalThis.document = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  const sessions = {
    list: { getSnapshot: () => ({ byId: rows ?? { main: { id: 'main', cwd, retainedBy: { mainView: 1 } } } }) },
    binding: id => ({ session: { projections: { faceOf: () => ({ getSnapshot: () => preset }) } } }),
  };
  const sidebarRight = { openResource: openResource ?? ((...args) => opened.push(args)) };
  const services = new Map([['sessions', sessions], ['sidebarRight', sidebarRight]]);
  const ctx = { get: name => services.get(name) };
  const dispose = installAcpFileLinks(ctx, {
    onError,
    isFileLinkPreset: id => id === 'oneagents-acp-antigravity' || id === 'oneagents-acp-agy2' || id === 'oneagents-acp-pi',
  });
  return {
    opened,
    dispose,
    click(href, options = {}) {
      let prevented = false;
      const event = {
        button: 0,
        defaultPrevented: false,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: { closest: () => ({ getAttribute: () => href }) },
        preventDefault: () => { prevented = true; },
        ...options,
      };
      listeners.get('click')?.(event);
      return prevented;
    },
    restore: () => {
      if (previous === undefined) delete globalThis.document;
      else globalThis.document = previous;
    },
  };
}

test('ACP file links open through the Sidebar with session scope and line navigation', () => {
  const f = fixture({ cwd: '/work' });
  try {
    assert.equal(f.click('file:///work/docs/a%20b.md#L4406-L4412'), true);
    assert.deepEqual(f.opened, [[
      'dsh-resource://file/session/main/docs/a%20b.md',
      { params: { line: 4406 } },
    ]]);
    assert.equal(f.click('file:///elsewhere/readme.md'), true);
    assert.deepEqual(f.opened[1], [
      'dsh-resource://file/session/main//elsewhere/readme.md',
    ]);
  } finally { f.dispose?.(); f.restore(); }
});

test('the bridge leaves standard sessions, external links and modified clicks alone', () => {
  const standard = fixture({ preset: 'standard' });
  try {
    assert.equal(standard.click('file:///work/a.md'), false);
    assert.deepEqual(standard.opened, []);
  } finally { standard.dispose?.(); standard.restore(); }

  const pi = fixture({ preset: 'oneagents-acp-pi' });
  try {
    assert.equal(pi.click('file:///work/README.md'), true);
    assert.deepEqual(pi.opened, [['dsh-resource://file/session/main/README.md']]);
  } finally { pi.dispose?.(); pi.restore(); }

  const grok = fixture({ preset: 'oneagents-acp-grok-build' });
  try {
    assert.equal(grok.click('file:///work/a.md'), false);
    assert.deepEqual(grok.opened, []);
  } finally { grok.dispose?.(); grok.restore(); }

  const acp = fixture();
  try {
    assert.equal(acp.click('https://example.com'), false);
    assert.equal(acp.click('file:///work/a.md', { metaKey: true }), false);
    assert.equal(acp.click('file:///work/a.md', { ctrlKey: true }), false);
    assert.equal(acp.click('file://server/share/a.md'), false);
    assert.equal(acp.click('file:///work/a.md', { defaultPrevented: true }), false);
    assert.deepEqual(acp.opened, []);
  } finally { acp.dispose?.(); acp.restore(); }
});

test('open failures are reported for both synchronous throws and rejected promises', async () => {
  for (const asynchronous of [false, true]) {
    const errors = [];
    const failure = new Error('no file tab');
    const f = fixture({
      onError: (path, error) => errors.push([path, error]),
      openResource: () => {
        if (asynchronous) return Promise.reject(failure);
        throw failure;
      },
    });
    try {
      assert.equal(f.click('file:///work/a.md'), true);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(errors, [['/work/a.md', failure]]);
    } finally { f.dispose?.(); f.restore(); }
  }
});

test('the bridge is conservative when the main session is ambiguous and cleans up on unload', () => {
  const ambiguous = fixture({ rows: {
    first: { id: 'first', cwd: '/one', retainedBy: { mainView: 1 } },
    second: { id: 'second', cwd: '/two', retainedBy: { mainView: 1 } },
  } });
  try {
    assert.equal(ambiguous.click('file:///one/a.md'), false);
    assert.deepEqual(ambiguous.opened, []);
  } finally { ambiguous.dispose?.(); ambiguous.restore(); }

  const f = fixture();
  try {
    assert.equal(typeof f.dispose, 'function');
    f.dispose();
    assert.equal(f.click('file:///work/a.md'), false);
    assert.deepEqual(f.opened, []);
  } finally { f.restore(); }
});
