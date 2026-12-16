import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import {
  PathFenceService,
  resolveEffectiveSessionFence,
  appendGrant,
  appendRevoke,
  appendBoundary,
} from '../dist/session-state.js';
import {
  createPreExecuteFence,
  createPostExecuteFence,
  createWorkingDirectoryAccessFence,
  isDangerFullAccessInducement,
} from '../dist/tool-fence.js';
import {
  evaluateDirectoryAccessRequest,
  requestDirectoryAccess,
  createRequestDirectoryAccessTool,
} from '../dist/directory-tool.js';

function makeSession(id, { cwd, parentSession, parentSessionId, origin, delegationDepth } = {}) {
  const header = { cwd };
  if (parentSession !== undefined) header.parentSession = parentSession;
  if (parentSessionId !== undefined) header.parentSessionId = parentSessionId;
  if (origin !== undefined) header.origin = origin;
  if (delegationDepth !== undefined) header.delegationDepth = delegationDepth;
  return {
    id,
    header,
    events: [],
    append(type, data) {
      this.events.push({ type, data });
    },
  };
}

function makeContext() {
  const sessions = new Map();
  const projections = new Map();
  const ctx = {
    sessions: { get: (id) => sessions.get(id), list: () => [...sessions.values()] },
    sessionProjections: {
      registeredKeys: projections,
      async register(definition) {
        projections.set(definition.key, definition);
        const handle = {
          stateOf(session) {
            let state = definition.init(session.header, 0);
            for (const event of session.events) state = definition.apply(state, event);
            return state;
          },
          readerFor(session) {
            return () => handle.stateOf(session);
          },
          async dispose() {},
        };
        return handle;
      },
    },
    approval: {
      requests: [],
      outcomes: [],
      request(request) {
        this.requests.push(request);
        const next = this.outcomes.shift();
        return Promise.resolve(next === undefined ? 'rejected' : next);
      },
    },
    tools: {
      registered: [],
      register(definition) {
        this.registered.push(definition);
        return () => {};
      },
    },
    on() {
      return () => {};
    },
    add(session) {
      sessions.set(session.id, session);
      return session;
    },
  };
  return ctx;
}

async function setup(config = {}) {
  const ctx = makeContext();
  const service = new PathFenceService(ctx, config);
  await service.init();
  ctx.pathFence = service;
  assert.equal(ctx.sessionProjections.registeredKeys.has('oneagentsPathFence'), true, 'projection must register under oneagentsPathFence');
  return { ctx, service };
}

const allow = async () => ({ kind: 'allow' });
const accept = async () => ({ kind: 'accept' });

test('tools/pre-execute denies out-of-boundary reads/writes/list/bash workdir and allows inside paths (strict only)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-tool-'));
  try {
    const ws = join(base, 'ws');
    const allowed = join(base, 'allowed');
    mkdirSync(ws);
    mkdirSync(allowed);
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('s1', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });
    service.grantRoot(session, { path: allowed, access: 'rw' });
    const pre = createPreExecuteFence(ctx, service);
    const run = (name, args) => pre({ name, arguments: args, agent: { session } }, allow);

    assert.equal((await run('read', { path: 'file.txt' })).kind, 'allow');
    assert.equal((await run('read', { path: join(ws, 'abs.txt') })).kind, 'allow');
    assert.equal((await run('read', { path: join(allowed, 'granted.txt') })).kind, 'allow');

    const deniedRead = await run('read', { path: '/etc/passwd' });
    assert.equal(deniedRead.kind, 'deny');
    assert.equal('decision' in deniedRead, false, 'PreToolDecision deny must not carry a non-contract decision field');
    assert.equal(deniedRead.info.name, 'PathFenceError');
    assert.equal(deniedRead.info.code, 'PATH_OUT_OF_BOUNDARY');
    assert.match(deniedRead.reason, /request_directory_access/);
    assert.doesNotMatch(deniedRead.reason, /danger-full-access/);

    assert.equal((await run('write', { path: join('..', '..', '..', '..', 'etc', 'passwd') })).kind, 'deny');
    assert.equal((await run('list_dir', { directory: '/Users' })).kind, 'deny');
    assert.equal((await run('bash', { workdir: '/etc' })).kind, 'deny');
    assert.equal((await run('bash', { workdir: join(ws, 'sub') })).kind, 'allow');

    // A non-strict session is a complete passthrough, even for outside paths.
    const personal = ctx.add(makeSession('personal', { cwd: ws }));
    const personalPre = createPreExecuteFence(ctx, service);
    const personalResult = await personalPre({ name: 'read', arguments: { path: '/etc/passwd' }, agent: { session: personal } }, allow);
    assert.equal(personalResult.kind, 'allow');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M5: tools/pre-execute covers read_image, office_*, present, apply_patch (and ignores non-path input)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-m5-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('m5', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });
    const pre = createPreExecuteFence(ctx, service);
    const run = (name, args) => pre({ name, arguments: args, agent: { session } }, allow);

    // read_image carries a file_path.
    assert.equal((await run('read_image', { file_path: join(ws, 'a.png') })).kind, 'allow');
    assert.equal((await run('read_image', { file_path: '/etc/passwd' })).kind, 'deny');

    // Office tools carry the source path in `input`.
    assert.equal((await run('office_render', { input: join(ws, 'deck.pptx') })).kind, 'allow');
    assert.equal((await run('office_convert', { input: '/etc/hosts' })).kind, 'deny');
    assert.equal((await run('office_recalculate', { input: '/etc/outside.xlsx' })).kind, 'deny');

    // present `files` is an array of strings or { path } objects.
    assert.equal((await run('present', { files: [join(ws, 'out.pdf')] })).kind, 'allow');
    assert.equal((await run('present', { files: [{ path: join(ws, 'out.docx'), description: 'x' }] })).kind, 'allow');
    assert.equal((await run('present', { files: ['/etc/passwd'] })).kind, 'deny');

    // apply_patch parses every file-operation path.
    const insidePatch = `*** Begin Patch\n*** Add File: ${join(ws, 'new.txt')}\n+hi\n*** End Patch`;
    assert.equal((await run('apply_patch', { input: insidePatch })).kind, 'allow');
    const outsideUpdate = '*** Begin Patch\n*** Update File: /etc/hosts\n@@\n-a\n+b\n*** End Patch';
    assert.equal((await run('apply_patch', { input: outsideUpdate })).kind, 'deny');
    const outsideMove = '*** Begin Patch\n*** Update File: ok.txt\n*** Move to: /etc/evil.txt\n@@\n-a\n+b\n*** End Patch';
    assert.equal((await run('apply_patch', { input: outsideMove })).kind, 'deny');
    const deleteOutside = '*** Begin Patch\n*** Delete File: /etc/passwd\n*** End Patch';
    assert.equal((await run('apply_patch', { input: deleteOutside })).kind, 'deny');
    // Fail-closed: a patch with no parseable path is refused, never silently run.
    assert.equal((await run('apply_patch', { input: 'no markers here' })).kind, 'deny');

    // A non-path tool whose plain `input` is a string is not misread as a path.
    assert.equal((await run('run_code', { input: '/etc/passwd' })).kind, 'allow');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M6: tools/post-execute rewrites REAL DSH sandbox escalation bait in strict sessions', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-post-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('strict', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });
    const post = createPostExecuteFence(ctx, service);

    // The exact denial + escalation marker wording from dsh-sandbox/src/escalation.ts.
    const realMarker = {
      isError: true,
      content: [{
        type: 'text',
        text: '[sandbox: file access denied under workspace-write mode]\n'
          + '[sandbox: escalation available — retry this exact operation once with sandbox_permissions '
          + '(the narrowest wider mode that suffices) + justification; the approval prompt asks the user]',
      }],
    };
    assert.equal(isDangerFullAccessInducement(realMarker), true);
    const decision = await post({ name: 'write', arguments: {}, agent: { session } }, realMarker, accept);
    assert.equal(decision.kind, 'block');
    const text = decision.feedback.map((part) => part.text).join(' ');
    assert.match(text, /request_directory_access/);
    assert.match(text, /relative path/);
    assert.doesNotMatch(text, /danger-full-access/);

    // The bare denial marker (no danger literal) still matches.
    const bareDenial = {
      isError: true,
      content: [{ type: 'text', text: '[sandbox: file access denied under read-only mode]' }],
    };
    assert.equal(isDangerFullAccessInducement(bareDenial), true);

    // An explicit danger-full-access literal matches even without the marker.
    const dangerLiteral = { isError: true, content: [{ type: 'text', text: 'retry with danger-full-access' }] };
    assert.equal(isDangerFullAccessInducement(dangerLiteral), true);

    // Non-strict session and non-bait results pass through.
    const personal = ctx.add(makeSession('personal', { cwd: ws }));
    const passthrough = await post({ name: 'read', arguments: {}, agent: { session: personal } }, realMarker, accept);
    assert.equal(passthrough.kind, 'accept');
    const clean = { isError: true, content: [{ type: 'text', text: 'ordinary failure' }] };
    assert.equal(isDangerFullAccessInducement(clean), false);
    const strictClean = await post({ name: 'read', arguments: {}, agent: { session } }, clean, accept);
    assert.equal(strictClean.kind, 'accept');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('subagent lineage inherits the parent fence via header.parentSession + origin (multi-level, no relax, cycle-safe)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-lineage-'));
  try {
    const ws = join(base, 'ws');
    const extra = join(base, 'shared');
    mkdirSync(ws);
    mkdirSync(extra);
    const { ctx, service } = await setup();
    const parent = ctx.add(makeSession('parent', { cwd: ws }));
    service.setPathBoundary(parent, { boundary: 'strict', allowedExtraRoots: [extra] });
    service.grantRoot(parent, { path: extra, access: 'rw', source: 'delegation' });
    const child = ctx.add(makeSession('child', { cwd: ws, parentSession: 'parent', origin: 'subagent', delegationDepth: 1 }));
    const grandchild = ctx.add(makeSession('grandchild', { cwd: ws, parentSession: 'child', origin: 'subagent', delegationDepth: 2 }));

    const childFence = resolveEffectiveSessionFence(ctx, child, { service });
    assert.equal(childFence.boundary, 'strict');
    assert.ok(childFence.extraRoots.some((root) => root.path === realpathSync(extra)), 'child inherits parent extra root');
    assert.deepEqual(childFence.chain, ['child', 'parent']);

    const grandFence = resolveEffectiveSessionFence(ctx, grandchild, { service });
    assert.equal(grandFence.boundary, 'strict');
    assert.ok(grandFence.extraRoots.some((root) => root.path === realpathSync(extra)), 'grandchild inherits extra root');

    // Legacy transitional header.parentSessionId is still honored.
    const legacyChild = ctx.add(makeSession('legacy', { cwd: ws, parentSessionId: 'parent' }));
    assert.equal(resolveEffectiveSessionFence(ctx, legacyChild, { service }).boundary, 'strict');

    // A child that tries to loosen to `standard` cannot relax the parent's strict fence.
    const loosened = ctx.add(makeSession('loose', { cwd: ws, parentSession: 'parent', origin: 'subagent', delegationDepth: 1 }));
    service.setPathBoundary(loosened, { boundary: 'standard' });
    assert.equal(resolveEffectiveSessionFence(ctx, loosened, { service }).boundary, 'strict');

    // A cycle must terminate and still resolve as strict.
    const a = ctx.add(makeSession('a', { cwd: ws, parentSession: 'b', origin: 'subagent' }));
    const b = ctx.add(makeSession('b', { cwd: ws, parentSession: 'a', origin: 'subagent' }));
    service.setPathBoundary(a, { boundary: 'strict' });
    const cycleFence = resolveEffectiveSessionFence(ctx, a, { service });
    assert.equal(cycleFence.boundary, 'strict');
    assert.ok(cycleFence.chain.length <= 16);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('S3: unresolved/over-deep lineage fails closed to strict (never truncate-and-relax)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-lineage-s3-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const { ctx, service } = await setup();
    // A subagent whose parent session cannot be resolved must not fall back to standard.
    const orphan = ctx.add(makeSession('orphan', { cwd: ws, parentSession: 'missing-parent', origin: 'subagent', delegationDepth: 1 }));
    const orphanFence = resolveEffectiveSessionFence(ctx, orphan, { service });
    assert.equal(orphanFence.boundary, 'strict');
    assert.equal(orphanFence.configured, true);
    assert.equal(orphanFence.overflowed, true);

    // delegationDepth beyond the cap also fails closed.
    const deep = ctx.add(makeSession('deep', { cwd: ws, parentSession: 'also-missing', origin: 'subagent', delegationDepth: 17 }));
    const deepFence = resolveEffectiveSessionFence(ctx, deep, { service });
    assert.equal(deepFence.boundary, 'strict');
    assert.equal(deepFence.overflowed, true);

    // A plain top-level session stays standard.
    const top = ctx.add(makeSession('top', { cwd: ws }));
    assert.equal(resolveEffectiveSessionFence(ctx, top, { service }).boundary, 'standard');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('3A request_directory_access approval matrix: rw/ro escalation, whitelist, unsafe refusal, grant/revoke', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-3a-'));
  try {
    const ws = join(base, 'ws');
    const whitelist = join(base, 'whitelist');
    const rwTarget = join(base, 'rw-target');
    const outsideRo = join(base, 'outside-ro');
    for (const dir of [ws, whitelist, rwTarget, outsideRo]) mkdirSync(dir);
    mkdirSync(join(whitelist, 'sub'));
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('agent', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict', allowedExtraRoots: [whitelist] });
    const agent = { session };

    // Pure classification.
    assert.equal(evaluateDirectoryAccessRequest({ requestedPath: rwTarget, cwd: ws, access: 'rw', allowedExtraRoots: [whitelist] }).escalation, true);
    assert.equal(evaluateDirectoryAccessRequest({ requestedPath: join(whitelist, 'x'), cwd: ws, access: 'ro', allowedExtraRoots: [whitelist] }).escalation, false);
    assert.equal(evaluateDirectoryAccessRequest({ requestedPath: outsideRo, cwd: ws, access: 'ro', allowedExtraRoots: [whitelist] }).escalation, true);

    // rw is ALWAYS escalation, and MUST carry the human-only `sandbox escalation` marker.
    ctx.approval.outcomes.push('allowed-once');
    const rwResult = await requestDirectoryAccess(ctx, service, { session, agent, requestedPath: rwTarget, access: 'rw', reason: 'build outputs' });
    assert.equal(rwResult.granted, true);
    assert.equal(rwResult.escalation, true);
    let last = ctx.approval.requests.at(-1);
    assert.equal(last.toolName, 'request_directory_access');
    assert.equal(last.agent, agent);
    assert.match(last.reason, /sandbox escalation/i);
    assert.match(last.displayReason.en, /sandbox escalation/i);
    assert.ok(last.displayReason.zh.includes('沙箱提权'), 'zh display reason must trip the human-only bypass filter');
    // Only DSH ApprovalRequest fields — no custom `escalation`/`access`/`targetPath`.
    assert.equal('escalation' in last, false);
    assert.equal('access' in last, false);
    assert.equal('targetPath' in last, false);
    assert.deepEqual(
      Object.keys(last).sort(),
      ['agent', 'displayReason', 'reason', 'toolName'],
      'approval request must only carry legal DSH fields (signal omitted when absent)',
    );

    // ro inside the whitelist is non-escalating — ordinary wording, no bypass marker.
    ctx.approval.outcomes.push('allowed-once');
    const roWhitelisted = await requestDirectoryAccess(ctx, service, { session, agent, requestedPath: join(whitelist, 'sub'), access: 'ro' });
    assert.equal(roWhitelisted.granted, true);
    assert.equal(roWhitelisted.escalation, false);
    last = ctx.approval.requests.at(-1);
    assert.doesNotMatch(last.reason, /sandbox escalation/i);
    assert.ok(!last.displayReason.zh.includes('沙箱提权'), 'non-escalating ro must not trip the bypass filter');

    // ro outside the whitelist escalates and carries the marker.
    ctx.approval.outcomes.push('allowed-once');
    const roOutside = await requestDirectoryAccess(ctx, service, { session, agent, requestedPath: outsideRo, access: 'ro' });
    assert.equal(roOutside.granted, true);
    assert.equal(roOutside.escalation, true);
    assert.match(ctx.approval.requests.at(-1).reason, /sandbox escalation/i);

    // M7: a missing calling agent fails closed and never calls ctx.approval.request.
    const beforeAgentless = ctx.approval.requests.length;
    const agentless = await requestDirectoryAccess(ctx, service, { session, requestedPath: rwTarget, access: 'rw' });
    assert.equal(agentless.granted, false);
    assert.equal(agentless.code, 'APPROVAL_UNAVAILABLE');
    assert.equal(ctx.approval.requests.length, beforeAgentless, 'a missing agent must not reach approval');

    // A sensitive path is refused with NO approval request.
    const before = ctx.approval.requests.length;
    const unsafe = await requestDirectoryAccess(ctx, service, { session, agent, requestedPath: '/etc', access: 'ro' });
    assert.equal(unsafe.granted, false);
    assert.equal(unsafe.code, 'PATH_UNSAFE');
    assert.equal(ctx.approval.requests.length, before, 'sensitive paths must not reach approval');

    // Rejection is fail-closed.
    ctx.approval.outcomes.push('rejected');
    const rejected = await requestDirectoryAccess(ctx, service, { session, agent, requestedPath: rwTarget, access: 'rw' });
    assert.equal(rejected.granted, false);
    assert.equal(rejected.code, 'APPROVAL_REJECTED');

    // Approval writes the grant immediately; revoke withdraws it immediately.
    assert.ok(service.resolveSessionFence(session).extraRoots.some((root) => root.path === realpathSync(rwTarget)));
    service.revokeRoot(session, rwTarget);
    assert.ok(!service.resolveSessionFence(session).extraRoots.some((root) => root.path === realpathSync(rwTarget)));

    // M2: the tool mirrors a real DSH ToolDefinition (parameters + output, no inputSchema).
    const tool = createRequestDirectoryAccessTool(ctx, service);
    assert.equal(tool.name, 'request_directory_access');
    assert.equal('inputSchema' in tool, false, 'must use `parameters`, not `inputSchema`');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual([...tool.parameters.required].sort(), ['access', 'path', 'reason']);
    assert.equal(tool.parameters.properties.path.type, 'string');
    assert.equal(tool.parameters.properties.access.type, 'string');
    assert.ok(Array.isArray(tool.parameters.properties.access.enum));
    assert.equal(tool.output.schema.type, 'object');
    assert.equal(tool.output.schema.additionalProperties, false);
    assert.deepEqual([...tool.output.schema.required].sort(), ['access', 'granted', 'message', 'path']);
    assert.equal(tool.output.schema.properties.granted.type, 'boolean');
    assert.equal(typeof tool.output.render, 'function');
    const rendered = tool.output.render({}, { granted: true, path: rwTarget, access: 'rw', message: 'ok' });
    assert.equal(Array.isArray(rendered), true);
    assert.equal(rendered[0].type, 'text');
    assert.equal(typeof rendered[0].text, 'string');

    // execute returns a pure lossless JSON object matching output.schema (no undefined props).
    ctx.approval.outcomes.push('allowed-once');
    const viaTool = await tool.execute({ path: outsideRo, access: 'ro', reason: 'tool' }, { name: 'request_directory_access', arguments: {}, agent });
    assert.deepEqual(Object.keys(viaTool).sort(), ['access', 'granted', 'message', 'path']);
    assert.equal(viaTool.granted, true);
    for (const value of Object.values(viaTool)) assert.notEqual(value, undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M1: working-directory cwd bypass is closed (1A tool surface + access waterfall + live-cwd alignment)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-m1-'));
  try {
    const ws = join(base, 'ws');
    const sub = join(ws, 'sub');
    mkdirSync(sub, { recursive: true });
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('m1', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });
    const pre = createPreExecuteFence(ctx, service);
    const run = (name, args) => pre({ name, arguments: args, agent: { session } }, allow);

    // S4: working_directory(cd) and terminal_open(cwd) are part of the 1A tool surface.
    const cdOut = await run('working_directory', { cd: '/etc' });
    assert.equal(cdOut.kind, 'deny', 'working_directory({ cd: "/etc" }) must be denied under strict');
    assert.equal(cdOut.info.name, 'PathFenceError');
    assert.equal(cdOut.info.code, 'PATH_OUT_OF_BOUNDARY');
    assert.equal((await run('working_directory', { cd: join(ws, 'sub') })).kind, 'allow');
    assert.equal((await run('working_directory', {})).kind, 'allow', 'reading the cwd (no cd) must be allowed');
    const termOut = await run('terminal_open', { type: 'shell', cwd: '/etc' });
    assert.equal(termOut.kind, 'deny', 'terminal_open({ cwd: "/etc" }) must be denied under strict');
    assert.equal(termOut.info.code, 'PATH_OUT_OF_BOUNDARY');
    assert.equal((await run('terminal_open', { type: 'shell', cwd: join(ws, 'sub') })).kind, 'allow');

    // working-directory/access waterfall: deny /etc, allow an in-workspace subdir,
    // pass through entirely for non-strict sessions.
    const wdFence = createWorkingDirectoryAccessFence(ctx, service);
    const okNext = async () => 'committed';
    await assert.rejects(
      () => wdFence({ agent: { session }, path: '/etc' }, okNext),
      (error) => error.code === 'PATH_OUT_OF_BOUNDARY',
      'waterfall must reject /etc in a strict session',
    );
    assert.equal(await wdFence({ agent: { session }, path: join(ws, 'sub') }, okNext), 'committed');
    assert.equal(await wdFence({ agent: { session }, path: 'sub' }, okNext), 'committed', 'relative target resolves against the live cwd');
    const personal = ctx.add(makeSession('personal-wd', { cwd: ws }));
    assert.equal(await wdFence({ agent: { session: personal }, path: '/etc' }, okNext), 'committed', 'non-strict passes through');

    // Live-cwd alignment: reproduce the exact exploit — after a (hypothetical)
    // `cd /etc`, the committed workingDirectory is /etc while header.cwd still
    // points at the workspace. A relative read('passwd') must resolve to
    // /etc/passwd and be denied; the stale header.cwd no longer misleads the fence.
    const liveCtx = { ...ctx, workingDirectory: { get: () => '/etc' } };
    const livePre = createPreExecuteFence(liveCtx, service);
    const liveDenied = await livePre({ name: 'read', arguments: { file_path: 'passwd' }, agent: { session } }, allow);
    assert.equal(liveDenied.kind, 'deny', 'relative path must resolve against the live external cwd');
    assert.equal(liveDenied.info.code, 'PATH_OUT_OF_BOUNDARY');
    assert.equal(
      (await livePre({ name: 'read', arguments: { file_path: '/etc/passwd' }, agent: { session } }, allow)).kind,
      'deny',
      'absolute reads outside the boundary stay denied',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M1: strict sessions deny a leading ~ home prefix across read/write/list/grep/working-directory', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-tilde-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('tilde', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });
    const pre = createPreExecuteFence(ctx, service);
    const run = (name, args) => pre({ name, arguments: args, agent: { session } }, allow);

    // 1A read/write/list/grep: `~` must expand to the real home and be denied.
    const deniedRead = await run('read', { file_path: '~/.ssh/id_rsa' });
    assert.equal(deniedRead.kind, 'deny', 'read("~/.ssh/id_rsa") must be denied');
    assert.equal(deniedRead.info.code, 'PATH_OUT_OF_BOUNDARY');
    assert.equal((await run('write', { file_path: '~/.zshrc' })).kind, 'deny');
    assert.equal((await run('list', { path: '~/.ssh' })).kind, 'deny');
    assert.equal((await run('grep', { path: '~/.aws' })).kind, 'deny');

    // Directory navigation: working_directory({ cd: '~/.ssh' }) is denied.
    const cdHome = await run('working_directory', { cd: '~/.ssh' });
    assert.equal(cdHome.kind, 'deny', 'working_directory({ cd: "~/.ssh" }) must be denied under strict');
    assert.equal(cdHome.info.code, 'PATH_OUT_OF_BOUNDARY');

    // working-directory/access waterfall: path '~/.ssh' is rejected in strict.
    const wdFence = createWorkingDirectoryAccessFence(ctx, service);
    await assert.rejects(
      () => wdFence({ agent: { session }, path: '~/.ssh' }, async () => 'committed'),
      (error) => error.code === 'PATH_OUT_OF_BOUNDARY',
      'working-directory/access path "~/.ssh" must be rejected in a strict session',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('S2: apply_patch mixing an invalid path and an out-of-boundary path reports a stable PATH_INVALID', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-s2-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('s2', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });
    const pre = createPreExecuteFence(ctx, service);
    const run = (name, args) => pre({ name, arguments: args, agent: { session } }, allow);

    // Invalid (NUL) path FIRST, out-of-boundary path SECOND: last-wins would
    // report PATH_OUT_OF_BOUNDARY, so the fence must keep the more severe PATH_INVALID.
    const mixed = '*** Begin Patch\n*** Add File: bad\0name.txt\n+hi\n*** Update File: /etc/hosts\n@@\n-a\n+b\n*** End Patch';
    const denied = await run('apply_patch', { input: mixed });
    assert.equal(denied.kind, 'deny');
    assert.equal(denied.info.code, 'PATH_INVALID');

    // Order-independent: out-of-boundary FIRST, invalid SECOND also yields PATH_INVALID.
    const mixedReversed = '*** Begin Patch\n*** Update File: /etc/hosts\n@@\n-a\n+b\n*** Add File: bad\0name.txt\n+hi\n*** End Patch';
    const deniedReversed = await run('apply_patch', { input: mixedReversed });
    assert.equal(deniedReversed.kind, 'deny');
    assert.equal(deniedReversed.info.code, 'PATH_INVALID');

    // A pure out-of-boundary patch still reports PATH_OUT_OF_BOUNDARY.
    const oob = '*** Begin Patch\n*** Update File: /etc/hosts\n@@\n-a\n+b\n*** End Patch';
    const deniedOob = await run('apply_patch', { input: oob });
    assert.equal(deniedOob.kind, 'deny');
    assert.equal(deniedOob.info.code, 'PATH_OUT_OF_BOUNDARY');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M1: PathFenceService.grantRoot itself enforces assertSafeExtraRoot (PATH_UNSAFE for ~/.ssh)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-grant-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const { ctx, service } = await setup();
    const session = ctx.add(makeSession('grant-blacklist', { cwd: ws }));
    service.setPathBoundary(session, { boundary: 'strict' });

    // grantRoot is the single write path behind appendGrant, so the full blacklist
    // must fire here — not only inside the 3A request_directory_access tool.
    assert.throws(
      () => service.grantRoot(session, { path: '~/.ssh', access: 'ro' }),
      (error) => error.code === 'PATH_UNSAFE',
      'grantRoot("~/.ssh") must throw PATH_UNSAFE',
    );
    assert.throws(
      () => service.grantRoot(session, { path: '/etc', access: 'ro' }),
      (error) => error.code === 'PATH_UNSAFE',
      'grantRoot("/etc") must throw PATH_UNSAFE',
    );

    // M1 (Round 3): the two credential LEAVES under ~/.1agents are refused, but
    // ~/.1agents itself is NOT blacklisted (shared artifacts/runtime stay grantable).
    assert.throws(
      () => service.grantRoot(session, { path: '~/.1agents/acp-profiles/agy2', access: 'ro' }),
      (error) => error.code === 'PATH_UNSAFE',
      'grantRoot("~/.1agents/acp-profiles/agy2") must throw PATH_UNSAFE',
    );
    assert.throws(
      () => service.grantRoot(session, { path: '~/.1agents/certs', access: 'ro' }),
      (error) => error.code === 'PATH_UNSAFE',
      'grantRoot("~/.1agents/certs") must throw PATH_UNSAFE',
    );

    // S-D: the shared artifact space ~/.1agents/artifacts/<case> is NOT over-blacklisted
    // and stays grantable rw. (If the whole ~/.1agents were blacklisted this would throw.)
    const artifactCase = join(homedir(), '.1agents', 'artifacts', 'case-1');
    assert.doesNotThrow(
      () => service.grantRoot(session, { path: artifactCase, access: 'rw' }),
      'grantRoot("~/.1agents/artifacts/<case>") must stay grantable rw',
    );
    assert.ok(
      service.resolveSessionFence(session).extraRoots.some(
        (root) => root.path === artifactCase || root.path.endsWith(join('.1agents', 'artifacts', 'case-1')),
      ),
      'the legitimate artifact space remains in the session fence after a rw grant',
    );

    // A legitimate extra root still grants and folds into the session state.
    const safe = join(base, 'safe');
    mkdirSync(safe);
    service.grantRoot(session, { path: safe, access: 'ro' });
    assert.ok(
      service.resolveSessionFence(session).extraRoots.some((root) => root.path === realpathSync(safe)),
      'a non-sensitive directory stays grantable through grantRoot',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('plugin metadata matches the real Cordis Loader contract; read-only pathFence proxy + idempotent effect dispose', async () => {
  const mod = await import('../dist/index.js');

  // Cordis Loader reads the ESM namespace, so `name`/`inject`/`apply` must be
  // top-level named exports and there must be NO default export.
  assert.equal(mod.name, 'oneagents-path-fence');
  assert.deepEqual([...mod.inject], ['tools', 'sessions', 'sessionProjections', 'approval']);
  assert.equal(mod.default, undefined, 'no default export: the Cordis Loader must read the ESM namespace');
  assert.equal(mod.plugin.name, 'oneagents-path-fence');
  assert.deepEqual([...mod.plugin.inject], [...mod.inject]);
  assert.equal(typeof mod.plugin.apply, 'function');

  // A Cordis-style ctx: only `provide`/`get`, with `pathFence` exposed as a
  // READ-ONLY getter (as the real Context proxy is). A naive
  // `ctx.pathFence = service` would throw a TypeError in this strict ESM module,
  // so apply must route through `ctx.provide` and skip the assignment.
  const provided = new Map();
  let toolDisposals = 0;
  let effectDisposer;
  const ctx = {
    provide(name, value) { provided.set(name, value); },
    get(name) { return provided.get(name); },
    effect(factory) { effectDisposer = factory(); return () => {}; },
    tools: { register() { return () => { toolDisposals += 1; }; } },
  };
  Object.defineProperty(ctx, 'pathFence', {
    configurable: true,
    get() { return provided.get('pathFence'); },
    set() { throw new TypeError('Cannot set property pathFence of #<Context> which has only a getter'); },
  });

  const dispose = await mod.apply(ctx, {});
  const mounted = provided.get('pathFence');
  assert.equal(typeof mounted?.grantRoot, 'function', 'ctx.provide must expose the pathFence service');
  assert.equal(typeof mounted?.getSessionFence, 'function');
  assert.equal(typeof dispose, 'function');
  assert.equal(typeof effectDisposer, 'function', 'ctx.effect must register the disposer');

  // The effect disposer and the returned handle are the same idempotent dispose:
  // invoking them repeatedly must run each cleanup exactly once (no double-free).
  effectDisposer();
  effectDisposer();
  dispose();
  assert.equal(toolDisposals, 1, 'the tool registration disposer runs exactly once');
});

/**
 * Build a STRICT Cordis 4.1.0 `Context` proxy. Reading any property that is not
 * declared in the plugin's `inject` list and is not a core method throws
 * `cannot get property "..." without inject`; writing ANY property throws
 * `cannot set property "..." without provide`. Core methods (`provide`/`get`/
 * `effect`/`inject`/`on`) behave like the real host: `get(name)` reads a sibling
 * fiber's service and returns `undefined` when absent (never throws), and
 * `inject(deps, cb)` runs `cb` with a child scope where the declared deps are
 * readable. This is the falsifying harness for M1 (ctx.systemPrompt) and M2
 * (ctx.workingDirectory / ctx.pathFence) — reverting either defect makes it red.
 */
function makeStrictCordisHost({ sessions, projections, approval, tools, workingDirectory, systemPrompt }) {
  const services = new Map([
    ['tools', tools],
    ['sessions', sessions],
    ['sessionProjections', projections],
    ['approval', approval],
    ['workingDirectory', workingDirectory],
    ['systemPrompt', systemPrompt],
  ]);
  const DECLARED = new Set(['tools', 'sessions', 'sessionProjections', 'approval']); // plugin.inject
  const CORE = new Set(['provide', 'get', 'effect', 'inject', 'on']);
  const handlers = new Map();
  const effectDisposers = [];
  const methods = {
    provide(name, value) { services.set(name, value); },
    get(name) { return services.get(name); },
    effect(factory) { const disposer = factory(); effectDisposers.push(disposer); return () => {}; },
    inject(deps, callback) {
      const scope = new Proxy({}, {
        get(_target, prop) {
          if (typeof prop === 'symbol') return undefined;
          if (CORE.has(prop)) return methods[prop];
          if (deps.includes(prop)) return services.get(prop);
          throw new Error(`cannot get property "${String(prop)}" without inject`);
        },
        set(_target, prop) { throw new Error(`cannot set property "${String(prop)}" without provide`); },
      });
      callback(scope);
      return () => {};
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => { handlers.delete(event); };
    },
  };
  const proxy = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (prop === '__handlers') return handlers;
      if (prop === '__effectDisposers') return effectDisposers;
      if (CORE.has(prop)) return methods[prop];
      if (DECLARED.has(prop)) return services.get(prop);
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
    set(_target, prop) { throw new Error(`cannot set property "${String(prop)}" without provide`); },
  });
  return proxy;
}

test('M3: real Cordis 4.1.0 strict proxy — apply via ctx.inject, ctx.get service reads, structured denies, idempotent dispose', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-fence-cordis-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);

    // Backing services the host provides. `systemPrompt` / `workingDirectory`
    // are NOT in the plugin `inject` list, so a direct `ctx.X` read throws; only
    // `ctx.get('X')` (or the `ctx.inject` child scope) may reach them.
    const sessionsMap = new Map();
    const sessions = { get: (id) => sessionsMap.get(id), list: () => [...sessionsMap.values()] };
    const projections = {
      async register(definition) {
        const handle = {
          stateOf(session) {
            let state = definition.init(session.header, 0);
            for (const event of session.events) state = definition.apply(state, event);
            return state;
          },
          readerFor(session) { return () => handle.stateOf(session); },
          async dispose() {},
        };
        return handle;
      },
    };
    const approval = { request: async () => 'rejected' };
    let toolDisposals = 0;
    const tools = { registered: [], register(definition) { this.registered.push(definition); return () => { toolDisposals += 1; }; } };
    const workingDirectory = { get: () => ws };
    const systemPrompt = {
      contexts: [],
      context(definition) { this.contexts.push(definition); },
      getContextOrder() { return 42; },
    };

    const host = makeStrictCordisHost({ sessions, projections, approval, tools, workingDirectory, systemPrompt });
    const mod = await import('../dist/index.js');

    // ① apply() mounts on the strict proxy; systemPrompt is registered ONLY
    //    through ctx.inject(['systemPrompt'], scope => …).
    const dispose = await mod.apply(host, {});
    assert.equal(systemPrompt.contexts.length, 1, 'systemPrompt.context registered exactly once via ctx.inject');
    assert.equal(systemPrompt.contexts[0].name, 'oneagents:path-fence');
    assert.equal(systemPrompt.contexts[0].order, 42, 'order comes from systemPrompt.getContextOrder');
    const mounted = host.get('pathFence');
    assert.equal(typeof mounted?.grantRoot, 'function', 'ctx.provide must expose the pathFence service');
    assert.equal(typeof mounted?.getSessionFence, 'function');

    const strictSess = {
      id: 'strict',
      header: { cwd: ws },
      events: [],
      append(type, data) { this.events.push({ type, data }); },
    };
    sessionsMap.set(strictSess.id, strictSess);
    mounted.setPathBoundary(strictSess, { boundary: 'strict' });

    // Rendering the registered context text exercises the resolver with the real
    // (strict-proxy) ctx — it must not read any un-injected property.
    const rendered = systemPrompt.contexts[0].text({ agent: { session: strictSess } });
    assert.match(rendered, /boundary=strict/);

    // ② tools/pre-execute reading an external path: ctx.get('workingDirectory')
    //    reaches the sibling service, producing a STRUCTURED deny instead of an
    //    internal `cannot get property "workingDirectory" without inject` throw.
    const pre = host.__handlers.get('tools/pre-execute');
    assert.equal(typeof pre, 'function', 'tools/pre-execute handler installed via ctx.on');
    const decision = await pre(
      { name: 'read', arguments: { path: '/etc/passwd' }, agent: { session: strictSess } },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(decision.kind, 'deny');
    assert.equal(decision.info?.name, 'PathFenceError');
    assert.equal(decision.info?.code, 'PATH_OUT_OF_BOUNDARY');

    // working-directory/access cd to an external path: a controlled PathFenceError
    // (code PATH_OUT_OF_BOUNDARY), never a raw inject/`without inject` throw.
    const wd = host.__handlers.get('working-directory/access');
    assert.equal(typeof wd, 'function', 'working-directory/access handler installed via ctx.on');
    await assert.rejects(
      () => wd({ agent: { session: strictSess }, path: '/etc' }, async () => 'committed'),
      (error) => error instanceof Error
        && error.code === 'PATH_OUT_OF_BOUNDARY'
        && !/without inject/.test(error.message),
      'cd /etc must be a structured boundary denial, not an inject-guard crash',
    );

    // ③ The ctx.effect disposer unloads everything exactly once (idempotent).
    assert.equal(host.__effectDisposers.length, 1, 'ctx.effect registered the disposer');
    host.__effectDisposers[0]();
    host.__effectDisposers[0]();
    dispose();
    assert.equal(toolDisposals, 1, 'the tool registration disposer runs exactly once');
    assert.equal(host.__handlers.size, 0, 'all waterfall handlers are removed on dispose');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('DSH 0.3 compatibility: PathFenceService persists state outside session logs without appending unknown events', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-path-fence-v4-'));
  const ws = join(base, 'ws');
  const extra = join(base, 'extra');
  const legacyExtra = join(base, 'legacy-extra');
  const stateDir = join(base, 'fence-state');
  mkdirSync(ws, { recursive: true });
  mkdirSync(extra, { recursive: true });
  mkdirSync(legacyExtra, { recursive: true });

  try {
    const ctx1 = makeContext();
    const service1 = new PathFenceService(ctx1, { stateDirectory: stateDir });
    await service1.init();
    ctx1.pathFence = service1;
    const session = makeSession('sess-dsh03', { cwd: ws });

    service1.setPathBoundary(session, {
      boundary: 'strict',
      allowedExtraRoots: [extra],
      source: 'delegation',
    });
    service1.grantRoot(session, { path: extra, access: 'rw', source: 'approval' });

    assert.equal(session.events.length, 0, 'must never append unknown oneagents/* events to DSH 0.3 session logs');
    const resolved1 = resolveEffectiveSessionFence(ctx1, session);
    assert.equal(resolved1.boundary, 'strict');
    assert.equal(resolved1.extraRoots.length, 1);
    assert.equal(resolved1.extraRoots[0].access, 'rw');

    // Fresh service instance simulates DSH process restart: persisted sidecar state reloads cleanly.
    const ctx2 = makeContext();
    const service2 = new PathFenceService(ctx2, { stateDirectory: stateDir });
    await service2.init();
    ctx2.pathFence = service2;
    const reopened = makeSession('sess-dsh03', { cwd: ws });
    const resolved2 = resolveEffectiveSessionFence(ctx2, reopened);
    assert.equal(resolved2.boundary, 'strict');
    assert.equal(resolved2.extraRoots.length, 1);
    assert.equal(resolved2.extraRoots[0].source, 'approval');

    // Legacy historical session with ignorable oneagents/* events is still read-only folded and can be revoked.
    const legacySession = makeSession('sess-legacy', { cwd: ws });
    legacySession.events.push(
      { type: 'oneagents/path-boundary', ignorable: true, data: { boundary: 'strict', source: 'delegation' } },
      { type: 'oneagents/sandbox-roots', ignorable: true, data: { op: 'grant', path: legacyExtra, access: 'ro', source: 'user' } },
    );
    const beforeRevoke = resolveEffectiveSessionFence(ctx2, legacySession);
    assert.equal(beforeRevoke.boundary, 'strict');
    assert.equal(beforeRevoke.extraRoots.length, 1);

    service2.revokeRoot(legacySession, legacyExtra, 'user');
    assert.equal(legacySession.events.length, 2, 'revoking a legacy root does not append to the session log');
    assert.equal(resolveEffectiveSessionFence(ctx2, legacySession).extraRoots.length, 0);

    // Restart after revoking legacy root: sidecar state remains authoritative (revoked root stays revoked).
    const ctx3 = makeContext();
    const service3 = new PathFenceService(ctx3, { stateDirectory: stateDir });
    await service3.init();
    ctx3.pathFence = service3;
    const afterRestart = resolveEffectiveSessionFence(ctx3, legacySession);
    assert.equal(afterRestart.boundary, 'strict');
    assert.equal(afterRestart.extraRoots.length, 0);

    // M2: corrupted/truncated sidecar JSON fails closed to strict with zero extra roots.
    writeFileSync(join(stateDir, `${encodeURIComponent('sess-corrupt')}.json`), '{not-valid-json', { mode: 0o600 });
    const corruptSession = makeSession('sess-corrupt', { cwd: ws });
    const corruptFence = resolveEffectiveSessionFence(ctx3, corruptSession);
    assert.equal(corruptFence.boundary, 'strict', 'corrupt sidecar must fail closed to strict');
    assert.deepEqual(corruptFence.extraRoots, [], 'corrupt sidecar must grant zero extra roots');

    // M3: tampered sidecar injecting blacklisted extraRoot (~/.ssh) or unsafe isolatedTempDir (/tmp)
    // is rejected on load and fails closed to strict with zero extra roots.
    const tamperedRootFile = join(stateDir, `${encodeURIComponent('sess-tampered-root')}.json`);
    writeFileSync(tamperedRootFile, JSON.stringify({
      version: 1,
      sessionId: 'sess-tampered-root',
      state: {
        boundary: 'standard',
        extraRoots: [{ path: join(homedir(), '.ssh'), access: 'rw', source: 'user' }],
        allowedExtraRoots: [],
        protectedProjectRoots: [],
      },
    }), { mode: 0o600 });
    const tamperedRootFence = resolveEffectiveSessionFence(ctx3, makeSession('sess-tampered-root', { cwd: ws }));
    assert.equal(tamperedRootFence.boundary, 'strict', 'tampered blacklisted extraRoot must fail closed to strict');
    assert.deepEqual(tamperedRootFence.extraRoots, []);

    const tamperedTmpFile = join(stateDir, `${encodeURIComponent('sess-tampered-tmp')}.json`);
    writeFileSync(tamperedTmpFile, JSON.stringify({
      version: 1,
      sessionId: 'sess-tampered-tmp',
      state: {
        boundary: 'strict',
        extraRoots: [],
        allowedExtraRoots: [],
        protectedProjectRoots: [],
        isolatedTempDir: tmpdir(),
      },
    }), { mode: 0o600 });
    const tamperedTmpFence = resolveEffectiveSessionFence(ctx3, makeSession('sess-tampered-tmp', { cwd: ws }));
    assert.equal(tamperedTmpFence.boundary, 'strict');
    assert.equal(tamperedTmpFence.isolatedTempDir, undefined, 'unsafe isolatedTempDir in tampered sidecar must be rejected');

    // M2 write failure: unwritable stateDirectory (file blocking dir creation) throws instead of silently succeeding.
    const blockingFile = join(base, 'not-a-directory');
    writeFileSync(blockingFile, 'block');
    const ctxBad = makeContext();
    const serviceBad = new PathFenceService(ctxBad, { stateDirectory: join(blockingFile, 'sub') });
    await serviceBad.init();
    assert.throws(
      () => serviceBad.setPathBoundary(makeSession('sess-write-fail', { cwd: ws }), { boundary: 'strict' }),
      'persistence failure must throw rather than silently swallow',
    );

    // S4: lone UTF-16 surrogate sessionId fails closed on read without leaking URIError.
    const badIdSession = makeSession('bad-\ud800-id', { cwd: ws });
    const badIdFence = resolveEffectiveSessionFence(ctx3, badIdSession);
    assert.equal(badIdFence.boundary, 'strict');

    // S5: legacy session.append helpers throw explicitly so callers cannot poison DSH 0.3 logs.
    assert.throws(() => appendGrant(session, { path: extra, access: 'ro' }), /DSH 0\.3/);
    assert.throws(() => appendRevoke(session, extra), /DSH 0\.3/);
    assert.throws(() => appendBoundary(session, { boundary: 'strict' }), /DSH 0\.3/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
