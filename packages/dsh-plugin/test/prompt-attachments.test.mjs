import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { selectPromptInput } from '../dist/prompt-input.js';
import {
  collectDurableUserMessages,
  extensionForImageMediaType,
  materializePromptText,
} from '../dist/prompt-attachments.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function makeTempWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-attachments-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('pure text prompts skip staging directory creation entirely', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'never-created');
  const selection = selectPromptInput(
    [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello world' }] }],
    new Set(),
  );
  assert.equal(selection.kind, 'prompt');
  const promptText = await materializePromptText(selection, { stagingDir });
  assert.equal(promptText, 'hello world');
  assert.equal(existsSync(stagingDir), false);
});

test('durable DSH images without host extension are staged into tmp with a matching image extension', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const digest = sha(PNG_BYTES);
  const hostObjPath = join(root, 'dsh-home', 'attachments', 'v1', 'objects', digest.slice(0, 2), digest);
  mkdirSync(join(root, 'dsh-home', 'attachments', 'v1', 'objects', digest.slice(0, 2)), { recursive: true });
  writeFileSync(hostObjPath, PNG_BYTES);

  const imageRef = {
    attachmentId: `sha256:${digest}`,
    mediaType: 'image/png',
    width: 1280,
    height: 720,
    bytes: PNG_BYTES.byteLength,
    name: '截图 1.png',
  };
  const selection = selectPromptInput([
    {
      id: 'm1',
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: imageRef },
        { type: 'text', text: '请帮我看一下这张图' },
      ],
    },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const promptText = await materializePromptText(selection, {
    stagingDir,
    attachments: { imageHostPath: () => hostObjPath },
  });

  const expectedPath = join(stagingDir, digest.slice(0, 16), '截图 1.png');
  assert.ok(existsSync(expectedPath), 'staged image file should exist');
  assert.deepEqual(readFileSync(expectedPath), PNG_BYTES);
  assert.match(promptText, /\[Uploaded image "截图 1\.png"/);
  assert.ok(promptText.includes(JSON.stringify(expectedPath)));
  assert.match(promptText, /1280x720px, image\/png/);
  assert.ok(promptText.endsWith('请帮我看一下这张图'));

  // Re-materializing the same message is deterministic and idempotent.
  const second = await materializePromptText(selection, {
    stagingDir,
    attachments: { imageHostPath: () => hostObjPath },
  });
  assert.equal(second, promptText);
});

test('normalized image whose display name lacks a matching extension receives the canonical extension', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const digest = sha(JPEG_BYTES);
  const imageRef = {
    attachmentId: `sha256:${digest}`,
    mediaType: 'image/jpeg',
    width: 800,
    height: 600,
    bytes: JPEG_BYTES.byteLength,
    name: '../../weird/photo.heic',
  };
  const selection = selectPromptInput([
    { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: imageRef }] },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const promptText = await materializePromptText(selection, {
    stagingDir,
    attachments: {
      imageHostPath: () => undefined,
      readImage: async ref => ({ ref, data: JPEG_BYTES }),
    },
  });

  const expectedPath = join(stagingDir, digest.slice(0, 16), 'photo.heic.jpg');
  assert.equal(basename(expectedPath), 'photo.heic.jpg');
  assert.deepEqual(readFileSync(expectedPath), JPEG_BYTES);
  assert.ok(promptText.includes(JSON.stringify(expectedPath)));
  assert.equal(extensionForImageMediaType('image/webp'), '.webp');
});

test('inline base64 image blocks are staged using magic-byte media type detection', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const digest = sha(PNG_BYTES);
  const selection = selectPromptInput([
    { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', data: PNG_BYTES.toString('base64') }] },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const promptText = await materializePromptText(selection, { stagingDir });
  const expectedPath = join(stagingDir, digest.slice(0, 16), 'image.png');
  assert.deepEqual(readFileSync(expectedPath), PNG_BYTES);
  assert.ok(promptText.includes(JSON.stringify(expectedPath)));
  assert.match(promptText, /image\/png/);
});

test('offloaded image degrades gracefully when unavailable from attachment store', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const imageRef = {
    attachmentId: `sha256:${'c'.repeat(64)}`,
    mediaType: 'image/png',
    name: 'old.png',
  };
  const selection = selectPromptInput([
    {
      id: 'm1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: imageRef, offloaded: true }, { type: 'text', text: 'remember?' }],
    },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const promptText = await materializePromptText(selection, { stagingDir });
  assert.match(promptText, /offloaded and its local copy is unavailable/);
  assert.ok(promptText.endsWith('remember?'));
});

test('raw FileBlock is staged verbatim via readFileStream fallback', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const fileBytes = Buffer.from('%PDF-1.7\nhello world\n');
  const digest = sha(fileBytes);
  const fileRef = {
    attachmentId: `sha256:${digest}`,
    name: 'dir/sub/specs.pdf',
    bytes: fileBytes.byteLength,
  };
  const selection = selectPromptInput([
    { id: 'f1', role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment: fileRef }] },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const promptText = await materializePromptText(selection, {
    stagingDir,
    attachments: {
      readFileStream: async function* () {
        yield fileBytes.subarray(0, 8);
        yield fileBytes.subarray(8);
      },
    },
  });

  const expectedPath = join(stagingDir, digest.slice(0, 16), 'specs.pdf');
  assert.deepEqual(readFileSync(expectedPath), fileBytes);
  assert.match(promptText, /\[Uploaded file "dir\/sub\/specs\.pdf"/);
  assert.ok(promptText.includes(JSON.stringify(expectedPath)));
});

test('dsh-llm projected FileBlock paths under ~/.dsh are rewritten to staged tmp paths via durable session events', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const fileBytes = Buffer.from('col1,col2\n1,2\n');
  const digest = sha(fileBytes);
  const hostFilePath = join(root, 'dsh-home', 'attachments', 'v1', 'files', digest.slice(0, 2), digest, 'data.csv');
  mkdirSync(join(root, 'dsh-home', 'attachments', 'v1', 'files', digest.slice(0, 2), digest), { recursive: true });
  writeFileSync(hostFilePath, fileBytes);

  const fileRef = { attachmentId: `sha256:${digest}`, name: 'data.csv', bytes: fileBytes.byteLength };
  const projectedHandle = `[File "data.csv" (${fileBytes.byteLength} bytes, sha256:${digest.slice(0, 8)}): verbatim read-only copy saved at ${JSON.stringify(hostFilePath)}. Read that path with your file tools when its contents are needed.]`;

  const session = {
    snapshotEvents: () => [
      {
        type: 'user/message',
        data: {
          id: 'msg-file-1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'file', attachment: fileRef }, { type: 'text', text: '分析这个 CSV' }],
        },
      },
    ],
  };

  const selection = selectPromptInput([
    {
      id: 'msg-file-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: projectedHandle }, { type: 'text', text: '分析这个 CSV' }],
    },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const durableMessages = collectDurableUserMessages(session, selection.input);
  const promptText = await materializePromptText(selection, {
    stagingDir,
    durableMessages,
    attachments: { fileHostPath: () => hostFilePath },
    fs: { processPathFromHostPath: p => p },
  });

  const expectedPath = join(stagingDir, digest.slice(0, 16), 'data.csv');
  assert.deepEqual(readFileSync(expectedPath), fileBytes);
  assert.ok(!promptText.includes(hostFilePath), 'private ~/.dsh host path must be replaced');
  assert.ok(promptText.includes(JSON.stringify(expectedPath)), 'staged tmp path must appear in prompt');
  assert.ok(promptText.endsWith('分析这个 CSV'));
});

test('dsh-llm unreadable-file fallback text is replaced with staged tmp handle', async t => {
  const root = makeTempWorkspace(t);
  const stagingDir = join(root, 'staged');
  const fileBytes = Buffer.from('notes');
  const digest = sha(fileBytes);
  const fileRef = { attachmentId: `sha256:${digest}`, name: 'notes.txt', bytes: fileBytes.byteLength };
  const unreadableHandle = `[File "notes.txt" (${fileBytes.byteLength} bytes, sha256:${digest.slice(0, 8)}) was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]`;

  const selection = selectPromptInput([
    { id: 'msg-file-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: unreadableHandle }] },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  const durableMessages = new Map([
    ['msg-file-2', { id: 'msg-file-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment: fileRef }] }],
  ]);

  const promptText = await materializePromptText(selection, {
    stagingDir,
    durableMessages,
    attachments: {
      readFileStream: async function* () { yield fileBytes; },
    },
  });

  const expectedPath = join(stagingDir, digest.slice(0, 16), 'notes.txt');
  assert.deepEqual(readFileSync(expectedPath), fileBytes);
  assert.ok(!promptText.includes('cannot access a readable path'));
  assert.ok(promptText.includes(JSON.stringify(expectedPath)));
});

test('refuses symlinked explicit staging directory', async t => {
  const root = makeTempWorkspace(t);
  const realTarget = join(root, 'real');
  const linkDir = join(root, 'symlink-staging');
  mkdirSync(realTarget, { recursive: true });
  symlinkSync(realTarget, linkDir);

  const selection = selectPromptInput([
    { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', data: PNG_BYTES.toString('base64') }] },
  ], new Set());
  assert.equal(selection.kind, 'prompt');

  await assert.rejects(
    materializePromptText(selection, { stagingDir: linkDir }),
    /unsafe attachment staging directory/,
  );
});
