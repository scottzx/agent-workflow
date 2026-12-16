/**
 * End-to-end wiring of `@1agents/dsh-path-fence` into the DSH A2A backend.
 *
 * The real fence plugin is mounted on a structural Cordis host here (no mock of
 * its own logic), so these tests fail when the A2A executor stops writing the
 * strict boundary, drops the main-worktree protection, or stops granting the
 * minimal Git/worktree roots. `native-approvals.ts` is exercised on the same
 * captured `ApprovalRequest` objects the 3A tool produces.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bindA2AExecution, unbindA2AExecution } from '@1agents/acp-service/a2a';
import {
  apply as mountPathFence,
  assertSafeExtraRoot,
  buildSeatbeltProfile,
  checkToolPathAccess,
  requestDirectoryAccess,
  resolveEffectiveSessionFence,
  resolvePathFencePolicy,
} from '../../dsh-path-fence/dist/index.js';
import { DshA2ABackend, isGrantableExtraRoot } from '../dist/a2a-executor.js';
import { isNativeBypassRequest, registerNativeApprovals } from '../dist/native-approvals.js';

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const allow = async () => ({ kind: 'allow' });

/**
 * The 1A policy a strict session actually runs with, built from the fence state
 * `DshA2ABackend` wrote.
 *
 * The platform temp roots are cleared on purpose: the fixture has to live under
 * `os.tmpdir()`, and the fence always grants `/tmp` + `os.tmpdir()`, so without
 * clearing them no real sibling-directory denial would be observable on either
 * POSIX platform.
 */
function strictPolicy(host, session, workspaceRoot) {
  const fence = resolveEffectiveSessionFence(host.ctx, session);
  return {
    mode: 'workspace-write',
    workspaceRoot,
    extraRoots: fence.extraRoots,
    pathBoundary: fence.boundary,
    protectedProjectRoots: fence.protectedProjectRoots,
    tempRoots: [],
  };
}

/** One 1A read/write decision for a canonical path. */
function decide(policy, cwd, kind, path) {
  return checkToolPathAccess({ requestedPath: path, cwd, kind, policy });
}

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=path-fence@example.test', '-c', 'user.name=Path Fence', ...args], { cwd, stdio: 'pipe' });
}

/** A structural Cordis host: sessions, projections, approvals, tools and waterfall listeners. */
function createHost() {
  const sessions = new Map();
  const agents = new Map();
  const listeners = new Map();
  const approvals = [];
  const tools = [];
  const ctx = {
    sessions: { get: (id) => sessions.get(id), list: () => [...sessions.values()] },
    sessionProjections: {
      async register(definition) {
        const fold = (session) => {
          let state = definition.init(session.header, 0);
          for (const event of session.events) state = definition.apply(state, event);
          return state;
        };
        return { stateOf: fold, readerFor: (session) => () => fold(session), async dispose() {} };
      },
    },
    approval: {
      requests: approvals,
      outcome: 'allowed-once',
      async request(request) {
        approvals.push(request);
        return ctx.approval.outcome;
      },
    },
    tools: {
      registered: tools,
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    on(name, listener, options) {
      const list = listeners.get(name) ?? [];
      if (options?.prepend) list.unshift(listener);
      else list.push(listener);
      listeners.set(name, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    get(name) {
      return name === 'pathFence' ? ctx.pathFence : undefined;
    },
  };
  return {
    ctx, sessions, agents, approvals, tools, listeners,
    /** Invoke the first registered waterfall listener (the way Cordis dispatches). */
    dispatch(name, ...args) {
      const list = listeners.get(name) ?? [];
      assert.ok(list.length > 0, `no listener registered for ${name}`);
      return list[0](...args);
    },
    /** The 1A fence exactly as a DSH tool call would reach it. */
    runTool(session, name, args) {
      return this.dispatch('tools/pre-execute', { name, arguments: args, agent: { session } }, allow);
    },
  };
}

function addSession(host, id, options = {}) {
  const header = { id, cwd: options.cwd };
  if (options.agentPreset !== undefined) header.agentPreset = options.agentPreset;
  if (options.parentSession !== undefined) header.parentSession = options.parentSession;
  if (options.origin !== undefined) header.origin = options.origin;
  if (options.delegationDepth !== undefined) header.delegationDepth = options.delegationDepth;
  const session = {
    id,
    header,
    events: [],
    append(type, data) {
      this.events.push({ type, data });
    },
    snapshotEvents() {
      return this.events;
    },
  };
  host.sessions.set(id, session);
  return session;
}

function addAgent(host, session) {
  const agent = {
    id: session.id,
    session,
    whenIdle: async () => {},
    cancel() {},
    inbox: { remove: () => false },
    ctx: { on: () => () => {} },
  };
  host.agents.set(agent.id, agent);
  return agent;
}

/** Minimal session controller: creates/resolves real Session objects and reports their header. */
function installSessionController(host) {
  const created = [];
  return {
    created,
    controller: {
      async inspect(id) {
        const session = host.sessions.get(id);
        if (!session) throw new Error(`Session ${id} not found`);
        const { cwd, agentPreset } = session.header;
        return { meta: { id, ...(cwd === undefined ? {} : { cwd }), ...(agentPreset === undefined ? {} : { agentPreset }) } };
      },
      async create(request) {
        const session = addSession(host, `a2a-session-${created.length + 1}`, { cwd: request.cwd, agentPreset: request.agentPreset });
        addAgent(host, session);
        created.push(request);
        return { sessionId: session.id, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) };
      },
      async resolveAgent(id) {
        const agent = host.agents.get(id);
        return agent === undefined ? { error: new Error('DSH Agent is unavailable') } : { agent };
      },
    },
  };
}

/** A host with the real `@1agents/dsh-path-fence` plugin mounted on `ctx.pathFence`. */
async function mountFencedHost(t) {
  const host = createHost();
  const sessions = installSessionController(host);
  host.ctx.sessionController = sessions.controller;
  host.requests = sessions.created;
  const unmount = await mountPathFence(host.ctx, {});
  t.after(unmount);
  assert.ok(host.ctx.pathFence, 'the plugin must register ctx.pathFence');
  assert.equal(host.tools.length, 1, 'the 3A request_directory_access tool must be registered');
  return host;
}

/** A real git repository plus a linked worktree, both canonical. */
function gitFixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-fence-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, 'main');
  mkdirSync(main);
  git(main, 'init', '--quiet');
  writeFileSync(join(main, 'main.txt'), 'main repository file\n');
  git(main, 'add', 'main.txt');
  git(main, 'commit', '--quiet', '-m', 'init');
  const worktree = join(base, 'worktree');
  git(main, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  writeFileSync(join(worktree, 'worktree.txt'), 'worktree file\n');
  return { base, main: realpathSync(main), worktree: realpathSync(worktree) };
}

test('an A2A task in a linked worktree gets a strict fence, main-repo protection and minimal git grants', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const host = await mountFencedHost(t);
  const backend = new DshA2ABackend(host.ctx);

  const target = await backend.prepare({ cwd: repo.worktree });
  const session = host.sessions.get(target.sessionId);
  assert.equal(target.cwd, repo.worktree);

  const fence = resolveEffectiveSessionFence(host.ctx, session);
  assert.equal(fence.boundary, 'strict', 'DshA2ABackend must write boundary: strict');
  assert.equal(fence.configured, true);
  assert.deepEqual([...fence.protectedProjectRoots], [repo.main], 'the main working tree root, not its .git directory');

  const gitDir = realpathSync(join(repo.main, '.git', 'worktrees', 'worktree'));
  const gitDirGrant = fence.extraRoots.find((root) => root.path === gitDir);
  assert.equal(gitDirGrant?.access, 'rw', "the linked worktree's git directory is writable");
  assert.equal(gitDirGrant?.source, 'worktree');
  const readOnlyGrants = fence.extraRoots.filter((root) => root.source === 'worktree' && root.access === 'ro');
  assert.ok(readOnlyGrants.length >= 4, 'shared objects/refs/info and metadata are read-only grants');
  assert.equal(fence.extraRoots.some((root) => root.path === repo.main), false, 'the main working tree is never granted');
  // A2A wiring stores fence state in plugin-owned storage and never appends unknown
  // `oneagents/*` events into DSH 0.3 session logs (which would block session reopen).
  assert.deepEqual(session.events.filter((event) => String(event.type).startsWith('oneagents/')), []);

  // 1A through the registered tools/pre-execute fence: a strict A2A session denies
  // out-of-boundary host paths, while the same decision in a personal session passes.
  assert.equal((await host.runTool(session, 'read', { path: '/etc/passwd' })).kind, 'deny');
  assert.equal((await host.runTool(session, 'write', { path: join(repo.worktree, 'new.txt'), content: 'x' })).kind, 'allow');

  // 1A decisions for the workspace vs. the sibling main repository, taken from the
  // exact fence state the backend wrote.
  const policy = strictPolicy(host, session, repo.worktree);
  assert.equal(decide(policy, repo.worktree, 'read', join(repo.worktree, 'worktree.txt')).allowed, true);
  assert.equal(decide(policy, repo.worktree, 'write', join(repo.worktree, 'new.txt')).allowed, true);
  const mainRead = decide(policy, repo.worktree, 'read', join(repo.main, 'main.txt'));
  assert.equal(mainRead.allowed, false);
  assert.equal(mainRead.code, 'PATH_OUT_OF_BOUNDARY');
  assert.equal(decide(policy, repo.worktree, 'write', join(repo.main, 'main.txt')).allowed, false);
  // Minimal `.git` grants keep git usable without exposing the main working tree.
  assert.equal(decide(policy, repo.worktree, 'read', join(gitDir, 'HEAD')).allowed, true);
  assert.equal(decide(policy, repo.worktree, 'read', join(repo.main, '.git', 'packed-refs')).allowed, true);

  // 2A: the resolved sandbox policy denies reads of the main worktree and still allows `.git`.
  const resolved = resolvePathFencePolicy(host.ctx, { mode: 'workspace-write', workspaceRoot: repo.worktree, sessionId: session.id });
  assert.deepEqual(resolved.protectedProjectRoots, [repo.main]);
  const profile = buildSeatbeltProfile(resolved);
  assert.match(profile, /\(deny file-read\*/);
  assert.ok(profile.includes(repo.main), 'the 2A profile must name the protected main worktree');

  // Reusing an existing session applies the same boundary.
  const reused = addSession(host, 'preexisting-standard', { cwd: repo.worktree });
  addAgent(host, reused);
  assert.equal(resolveEffectiveSessionFence(host.ctx, reused).boundary, 'standard');
  await backend.prepare({ sessionId: reused.id });
  assert.equal(resolveEffectiveSessionFence(host.ctx, reused).boundary, 'strict', 'reused sessions are fenced too');
});

test('host config and preflight task directories merge into the A2A fence with minimal grants', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const host = await mountFencedHost(t);
  const extraProtected = join(repo.base, 'protected-sibling');
  const artifactSpace = join(repo.base, 'artifact-space');
  const sharedRead = join(repo.base, 'shared-read');
  for (const directory of [extraProtected, artifactSpace, sharedRead]) mkdirSync(directory);
  const jobDirectory = join(repo.worktree, '.1agents', 'jobs', 'job-1');

  const backend = new DshA2ABackend(host.ctx, undefined, undefined, {
    protectedProjectRoots: [extraProtected],
    allowedExtraRoots: [sharedRead],
  });
  const target = await backend.prepare({ cwd: repo.worktree, preflight: { jobDirectory, artifactSpace } });
  const session = host.sessions.get(target.sessionId);
  const fence = resolveEffectiveSessionFence(host.ctx, session);

  assert.deepEqual(fence.boundary, 'strict');
  assert.deepEqual([...fence.protectedProjectRoots].sort(), [repo.main, realpathSync(extraProtected)].sort());
  const allowed = fence.allowedExtraRoots.map((path) => realpathSync(path));
  for (const directory of [artifactSpace, sharedRead, jobDirectory]) {
    assert.ok(allowed.includes(realpathSync(directory)), `${directory} is pre-approved for non-escalating ro requests`);
  }
  // Only directories outside the workspace need a grant; the in-workspace job dir already is writable.
  assert.equal(fence.extraRoots.find((root) => root.path === realpathSync(artifactSpace))?.access, 'rw');
  assert.equal(fence.extraRoots.some((root) => root.path === realpathSync(jobDirectory)), false);
  // The configured protected sibling is also enforced by 2A.
  const resolved = resolvePathFencePolicy(host.ctx, { mode: 'workspace-write', workspaceRoot: repo.worktree, sessionId: session.id });
  assert.ok(resolved.protectedProjectRoots.includes(realpathSync(extraProtected)));
});

test('P1: input.preflight.readOnlyPaths grants ONLY read access, never a write', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const host = await mountFencedHost(t);
  // A directory and a regular file OUTSIDE the workspace, both really existing.
  const readDir = join(repo.base, 'shared-notes');
  const readFile = join(repo.base, 'shared-notes', 'brief.md');
  mkdirSync(readDir);
  writeFileSync(readFile, '# brief\n');

  const backend = new DshA2ABackend(host.ctx);
  const target = await backend.prepare({ cwd: repo.worktree, preflight: { readOnlyPaths: [readDir, readFile] } });
  const session = host.sessions.get(target.sessionId);
  const fence = resolveEffectiveSessionFence(host.ctx, session);

  const dirGrant = fence.extraRoots.find((root) => root.path === realpathSync(readDir));
  assert.equal(dirGrant?.access, 'ro', 'a declared read-only directory is granted ro');
  assert.equal(dirGrant?.source, 'delegation');
  // A declared regular file is granted AS ITSELF, never widened to a sibling-bearing directory.
  assert.equal(fence.extraRoots.find((root) => root.path === realpathSync(readFile))?.access, 'ro', 'the file itself is granted ro');
  // No `rw` ever appears for a readOnlyPaths entry.
  for (const path of [realpathSync(readDir), realpathSync(readFile)]) {
    assert.notEqual(fence.extraRoots.find((root) => root.path === path)?.access, 'rw');
  }

  // A file whose PARENT is NOT separately declared must NOT widen access to that parent directory
  // (which would expose sibling files such as `.env`).
  const loneDir = join(repo.base, 'lone-notes');
  const loneFile = join(loneDir, 'secret-free.md');
  mkdirSync(loneDir);
  writeFileSync(loneFile, '# lone\n');
  const host1b = await mountFencedHost(t);
  const target1b = await new DshA2ABackend(host1b.ctx)
    .prepare({ cwd: repo.worktree, preflight: { readOnlyPaths: [loneFile] } });
  const fence1b = resolveEffectiveSessionFence(host1b.ctx, host1b.sessions.get(target1b.sessionId));
  assert.equal(fence1b.extraRoots.find((root) => root.path === realpathSync(loneFile))?.access, 'ro',
    'the lone file itself is granted ro');
  assert.equal(fence1b.extraRoots.some((root) => root.path === realpathSync(loneDir)), false,
    'the lone file is not widened to its parent directory (grantRoot)');
  assert.equal(fence1b.allowedExtraRoots.some((path) => realpathSync(path) === realpathSync(loneDir)), false,
    'the lone file is not widened to its parent directory (allowedExtraRoots)');

  // 1A: reads are allowed, writes are not.
  const policy = strictPolicy(host, session, repo.worktree);
  assert.equal(decide(policy, repo.worktree, 'read', readFile).allowed, true, 'the declared read path is readable');
  assert.equal(decide(policy, repo.worktree, 'write', readFile).allowed, false, 'the declared read path is NOT writable');

  // A sensitive entry fails the whole admission closed: never a silent drop, never a broad grant.
  const host2 = await mountFencedHost(t);
  await assert.rejects(
    new DshA2ABackend(host2.ctx).prepare({ cwd: repo.worktree, preflight: { readOnlyPaths: [join(homedir(), '.ssh')] } }),
    /sensitive-path blacklist|does not exist/,
  );

  // A host-config PROTECTED root declared as a read-only path must not leak into the fence at all:
  // neither `grantRoot` (extraRoots) nor the pre-approved allowlist (allowedExtraRoots).
  const protectedSibling = join(repo.base, 'protected-notes');
  mkdirSync(protectedSibling);
  const host3 = await mountFencedHost(t);
  const backend3 = new DshA2ABackend(host3.ctx, undefined, undefined, { protectedProjectRoots: [protectedSibling] });
  const target3 = await backend3.prepare({ cwd: repo.worktree, preflight: { readOnlyPaths: [protectedSibling] } });
  const fence3 = resolveEffectiveSessionFence(host3.ctx, host3.sessions.get(target3.sessionId));
  const canonicalProtected = realpathSync(protectedSibling);
  assert.equal(fence3.extraRoots.some((root) => root.path === canonicalProtected), false,
    'a protected root is never granted');
  assert.equal(fence3.allowedExtraRoots.some((path) => realpathSync(path) === canonicalProtected), false,
    'a protected root never enters allowedExtraRoots');
});

test('ordinary personal sessions stay standard and keep the tool fence transparent', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const host = await mountFencedHost(t);
  const personal = addSession(host, 'personal-session', { cwd: repo.base });

  assert.equal(resolveEffectiveSessionFence(host.ctx, personal).boundary, 'standard');
  assert.equal(host.ctx.pathFence.resolveSessionFence(personal), null, 'no fence state is written for a personal session');
  // Nothing is denied outside a strict boundary.
  assert.equal((await host.runTool(personal, 'read', { path: '/etc/passwd' })).kind, 'allow');
  assert.equal((await host.runTool(personal, 'read', { path: join(repo.main, 'main.txt') })).kind, 'allow');
  assert.equal((await host.runTool(personal, 'bash', { workdir: dirname(repo.base) })).kind, 'allow');
  assert.equal((await host.runTool(personal, 'write', { path: join(repo.base, 'scratch.txt'), content: 'x' })).kind, 'allow');

  // Only A2A sessions of the same host are fenced.
  const target = await new DshA2ABackend(host.ctx).prepare({ cwd: repo.worktree });
  const fenced = host.sessions.get(target.sessionId);
  assert.equal(resolveEffectiveSessionFence(host.ctx, fenced).boundary, 'strict');
  assert.equal((await host.runTool(fenced, 'read', { path: '/etc/passwd' })).kind, 'deny');
  assert.equal(resolveEffectiveSessionFence(host.ctx, personal).boundary, 'standard');
  assert.equal((await host.runTool(personal, 'read', { path: '/etc/passwd' })).kind, 'allow');
});

test('A2A subagents inherit the parent fence and cannot relax it', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const host = await mountFencedHost(t);
  const target = await new DshA2ABackend(host.ctx).prepare({ cwd: repo.worktree });
  const parent = host.sessions.get(target.sessionId);
  const child = addSession(host, 'subagent-1', {
    cwd: repo.worktree, parentSession: parent.id, origin: 'subagent', delegationDepth: 1,
  });
  addAgent(host, child);

  const childFence = resolveEffectiveSessionFence(host.ctx, child);
  assert.equal(childFence.boundary, 'strict', 'a subagent inherits strict without configuring anything');
  assert.deepEqual(childFence.protectedProjectRoots, [repo.main]);
  assert.deepEqual(childFence.chain, ['subagent-1', parent.id]);
  assert.equal(childFence.extraRoots.some((root) => root.source === 'worktree'), true, 'worktree grants are inherited too');

  assert.equal((await host.runTool(child, 'read', { path: '/etc/passwd' })).kind, 'deny');
  assert.equal((await host.runTool(child, 'read', { path: join(repo.worktree, 'worktree.txt') })).kind, 'allow');
  const childPolicy = strictPolicy(host, child, repo.worktree);
  assert.equal(decide(childPolicy, repo.worktree, 'read', join(repo.main, 'main.txt')).allowed, false);
  assert.equal(decide(childPolicy, repo.worktree, 'write', join(repo.main, 'main.txt')).allowed, false);

  // The child cannot widen the boundary it inherited.
  host.ctx.pathFence.setPathBoundary(child, { boundary: 'standard' });
  assert.equal(resolveEffectiveSessionFence(host.ctx, child).boundary, 'strict', 'strictest boundary in the chain wins');
  assert.equal((await host.runTool(child, 'read', { path: '/etc/passwd' })).kind, 'deny');
  assert.equal(decide(strictPolicy(host, child, repo.worktree), repo.worktree, 'read', join(repo.main, 'main.txt')).allowed, false);

  // An unreadable parent link fails closed instead of silently relaxing the child.
  const orphan = addSession(host, 'subagent-orphan', {
    cwd: repo.worktree, parentSession: 'missing-parent', origin: 'subagent', delegationDepth: 1,
  });
  const orphanFence = resolveEffectiveSessionFence(host.ctx, orphan);
  assert.equal(orphanFence.boundary, 'strict');
  assert.equal(orphanFence.overflowed, true);
  assert.equal((await host.runTool(orphan, 'read', { path: '/etc/passwd' })).kind, 'deny');
});

test('3A directory requests escalate rw and unknown ro to the human gate, and only whitelisted ro to the coach', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-approval-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'workspace');
  const outside = join(base, 'outside');
  const stray = join(base, 'stray');
  const shared = join(base, 'shared');
  for (const directory of [workspace, outside, stray, shared]) mkdirSync(directory);

  const host = await mountFencedHost(t);
  const backend = new DshA2ABackend(host.ctx, undefined, undefined, { allowedExtraRoots: [shared] });
  const target = await backend.prepare({ cwd: workspace });
  const session = host.sessions.get(target.sessionId);
  const agent = host.agents.get(target.sessionId);
  const ask = (requestedPath, access) => requestDirectoryAccess(host.ctx, host.ctx.pathFence, {
    session, agent, requestedPath, access, reason: 'inspect a neighbouring directory',
  });

  const rw = await ask(outside, 'rw');
  assert.equal(rw.granted, true);
  const rwRequest = host.approvals.at(-1);
  assert.equal(rwRequest.toolName, 'request_directory_access');
  assert.equal(rwRequest.escalation, undefined, 'the host contract carries no custom escalation field');
  assert.equal(isNativeBypassRequest(rwRequest), true, 'rw is a human-only escalation');

  const strayRo = await ask(stray, 'ro');
  assert.equal(strayRo.granted, true);
  assert.equal(strayRo.escalation, true);
  const strayRequest = host.approvals.at(-1);
  assert.equal(isNativeBypassRequest(strayRequest), true, 'a ro request outside the whitelist escalates too');

  const sharedRo = await ask(shared, 'ro');
  assert.equal(sharedRo.granted, true);
  assert.equal(sharedRo.escalation, false);
  const sharedRequest = host.approvals.at(-1);
  assert.equal(isNativeBypassRequest(sharedRequest), false, 'a whitelisted ro request is non-escalating');

  const before = host.approvals.length;
  const sensitive = await ask(join(homedir(), '.ssh'), 'ro');
  assert.equal(sensitive.granted, false);
  assert.equal(sensitive.code, 'PATH_UNSAFE');
  assert.equal(host.approvals.length, before, 'a sensitive host path never reaches the approval channel');

  // The native-approvals gate on the same captured requests.
  const callsOpen = [];
  let coachAnswers = 0;
  const client = {
    async open(input) {
      callsOpen.push(input);
      return { requestId: input.requestId, status: 'pending' };
    },
    async wait() {
      return { status: 'answered', answer: { outcome: 'approved' } };
    },
    async report() {},
  };
  const unmountApprovals = registerNativeApprovals(host.ctx, client);
  bindA2AExecution(session.id, { jobId: 'job-path-fence', attemptId: 'attempt-1' });
  t.after(() => {
    unmountApprovals();
    unbindA2AExecution(session.id);
  });
  const coachNext = async () => {
    coachAnswers += 1;
    return 'unavailable';
  };

  assert.equal(await host.dispatch('approval/request', rwRequest, coachNext), 'allowed-once');
  assert.equal(callsOpen.length, 1);
  assert.equal(callsOpen[0].escalation, true, 'the workbench gate is flagged as an escalation');
  assert.equal(coachAnswers, 0, 'a human-only escalation never reaches a non-human answerer');

  assert.equal(await host.dispatch('approval/request', sharedRequest, coachNext), 'allowed-once');
  assert.equal(callsOpen.length, 2);
  assert.equal('escalation' in callsOpen[1], false, 'a whitelisted ro request is not an escalation');
  assert.equal(coachAnswers, 0);
});

test('a host without the fence keeps A2A working, and requirePathFence fails closed', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const plain = createHost();
  plain.ctx.sessionController = installSessionController(plain).controller;

  const target = await new DshA2ABackend(plain.ctx).prepare({ cwd: repo.worktree });
  assert.equal(plain.ctx.pathFence, undefined);
  assert.deepEqual(plain.sessions.get(target.sessionId).events, [], 'an old host receives no fence events');

  await assert.rejects(
    new DshA2ABackend(plain.ctx, undefined, undefined, { requirePathFence: true }).prepare({ cwd: repo.worktree }),
    (error) => error.code === 'PATH_FENCE_UNAVAILABLE' && /no path-fence service/.test(error.message),
  );

  // A throwing service lookup (real Cordis proxy on an unregistered service) is "not mounted".
  const trapped = createHost();
  trapped.ctx.sessionController = installSessionController(trapped).controller;
  trapped.ctx.get = () => { throw new Error('unregistered service proxy'); };
  assert.ok((await new DshA2ABackend(trapped.ctx).prepare({ cwd: repo.worktree })).sessionId);
  await assert.rejects(
    new DshA2ABackend(trapped.ctx, undefined, undefined, { requirePathFence: true }).prepare({ cwd: repo.worktree }),
    (error) => error.code === 'PATH_FENCE_UNAVAILABLE',
  );
});

test('M1: a forged <cwd>/.git file cannot smuggle an external directory into the fence', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-forged-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'workspace');
  const external = join(base, 'external');
  mkdirSync(workspace);
  mkdirSync(external);
  // Forged `.git`: a plain file pointing at an ordinary external directory. The
  // executor must NOT grant that directory (nor guess it as a protected root).
  writeFileSync(join(workspace, '.git'), `gitdir: ${external}\n`);

  const host = await mountFencedHost(t);
  const backend = new DshA2ABackend(host.ctx);
  const target = await backend.prepare({ cwd: workspace });
  const session = host.sessions.get(target.sessionId);
  const fence = resolveEffectiveSessionFence(host.ctx, session);

  assert.equal(fence.boundary, 'strict');
  assert.equal(
    fence.extraRoots.some((root) => root.path === realpathSync(external)),
    false,
    'a forged gitdir must never enter fence.extraRoots',
  );
  assert.equal(
    fence.protectedProjectRoots.some((path) => path === realpathSync(external) || path === realpathSync(base)),
    false,
    'a forged gitdir must not add an unrelated protected project root',
  );
});

test('S2: requirePathFence refuses before sessionController.create (no orphan session)', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const plain = createHost();
  const sessions = installSessionController(plain);
  plain.ctx.sessionController = sessions.controller;

  await assert.rejects(
    new DshA2ABackend(plain.ctx, undefined, undefined, { requirePathFence: true }).prepare({ cwd: repo.worktree }),
    (error) => error.code === 'PATH_FENCE_UNAVAILABLE',
  );
  assert.equal(sessions.created.length, 0, 'no session may be created when the required fence is unavailable');
});

test('S3/S4/S5: reusing a session unions whitelists, adds no duplicate grants and preserves approval grants', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const host = await mountFencedHost(t);
  const artifact = join(repo.base, 'artifact');
  const approved = join(repo.base, 'approved');
  for (const directory of [artifact, approved]) mkdirSync(directory);

  let grantCallCount = 0;
  const origGrantRoot = host.ctx.pathFence.grantRoot.bind(host.ctx.pathFence);
  host.ctx.pathFence.grantRoot = (...args) => {
    grantCallCount += 1;
    return origGrantRoot(...args);
  };

  const backend = new DshA2ABackend(host.ctx);
  const target = await backend.prepare({ cwd: repo.worktree, preflight: { artifactSpace: artifact } });
  const session = host.sessions.get(target.sessionId);

  const fence1 = resolveEffectiveSessionFence(host.ctx, session);
  assert.ok(
    fence1.allowedExtraRoots.map((path) => realpathSync(path)).includes(realpathSync(artifact)),
    'the first prepare pre-approves the declared artifact space',
  );
  const firstCount = grantCallCount;

  // A human grants ro on `approved` (source: approval). The backend must never
  // overwrite its source or upgrade its access from a later delegation grant.
  host.ctx.pathFence.grantRoot(session, { path: approved, access: 'ro', source: 'approval' });
  assert.equal(grantCallCount, firstCount + 1, 'the approval adds exactly one grant');
  const afterApproval = grantCallCount;

  // Reuse #1: no preflight restated. The whitelist must be carried forward (never
  // narrowed) and no duplicate grants may be re-written.
  await backend.prepare({ sessionId: session.id });
  assert.equal(grantCallCount, afterApproval, 'reuse must not re-grant existing roots');
  const fence2 = resolveEffectiveSessionFence(host.ctx, session);
  assert.ok(
    fence2.allowedExtraRoots.map((path) => realpathSync(path)).includes(realpathSync(artifact)),
    'a continuation that omits preflight must not narrow the previous whitelist',
  );
  assert.ok(fence2.extraRoots.some((root) => root.path === realpathSync(artifact)), 'the existing task-dir grant persists');

  // Reuse #2: re-declares `approved` as a task directory (rw delegation). The
  // human approval must win: source stays 'approval' and access stays 'ro'.
  await backend.prepare({ sessionId: session.id, preflight: { artifactSpace: approved } });
  assert.equal(grantCallCount, afterApproval, 'a grant already present as an approval is not re-written');
  const fence3 = resolveEffectiveSessionFence(host.ctx, session);
  const approvedRoot = fence3.extraRoots.find((root) => root.path === realpathSync(approved));
  assert.equal(approvedRoot?.source, 'approval', 'a human approval grant is preserved over a delegation grant');
  assert.equal(approvedRoot?.access, 'ro', 'the backend must not upgrade an approval grant to rw');
});

test('M1/S-A/S-D: ~/.1agents credential leaves refused, shared artifacts space stays grantable, /etc depth closed', () => {
  // S-D: the shared artifact space `~/.1agents/artifacts/<case>` must not be
  // collateral damage from the credential-leaf blacklist. Both layers agree it is safe.
  const artifactsCase = join(homedir(), '.1agents', 'artifacts', 'case-1');
  assert.doesNotThrow(
    () => assertSafeExtraRoot(artifactsCase),
    'assertSafeExtraRoot(~/.1agents/artifacts/<case>) must not throw',
  );
  assert.equal(isGrantableExtraRoot(artifactsCase), true, 'isGrantableExtraRoot(~/.1agents/artifacts/<case>) must be true');

  // M1 (Round 3): the two credential LEAVES under ~/.1agents are refused on both
  // the packaged blacklist and the executor's local depth check.
  for (const leaf of [
    join(homedir(), '.1agents', 'acp-profiles', 'agy2'),
    join(homedir(), '.1agents', 'certs'),
  ]) {
    assert.throws(
      () => assertSafeExtraRoot(leaf),
      (error) => error.code === 'PATH_UNSAFE',
      `assertSafeExtraRoot(${leaf}) must throw PATH_UNSAFE`,
    );
    assert.equal(isGrantableExtraRoot(leaf), false, `isGrantableExtraRoot(${leaf}) must be false`);
  }

  // S-A: the executor's local check resolves the `/etc` subtree root the same way
  // the packaged fence does, so a macOS `/etc -> /private/etc` alias cannot leave a
  // depth gap (`/private/etc/passwd` must be refused here, not only by the service).
  assert.equal(
    isGrantableExtraRoot('/etc/passwd'),
    false,
    'isGrantableExtraRoot("/etc/passwd") must be false (canonical /etc subtree)',
  );

  // S-A2: `~/.1agents` itself is an ancestor of the credential leaves, so BOTH layers
  // must refuse it (previously isGrantableExtraRoot wrongly allowed the whole dir).
  const agentsRoot = join(homedir(), '.1agents');
  assert.throws(
    () => assertSafeExtraRoot(agentsRoot),
    (error) => error.code === 'PATH_UNSAFE',
    'assertSafeExtraRoot(~/.1agents) must throw PATH_UNSAFE',
  );
  assert.equal(isGrantableExtraRoot(agentsRoot), false, 'isGrantableExtraRoot(~/.1agents) must be false');

  // S-D-2: the shared runtime space `~/.1agents/runtime/<role>` stays grantable through
  // BOTH layers (only the `.1agents` root and the two credential leaves are refused).
  const runtimeRole = join(homedir(), '.1agents', 'runtime', 'role-x');
  assert.doesNotThrow(
    () => assertSafeExtraRoot(runtimeRole),
    'assertSafeExtraRoot(~/.1agents/runtime/<role>) must not throw',
  );
  assert.equal(isGrantableExtraRoot(runtimeRole), true, 'isGrantableExtraRoot(~/.1agents/runtime/<role>) must be true');
});

test('S-C-2: a host pathFence service missing getSessionFence warns exactly once about version skew', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-skew-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);

  const host = createHost();
  host.ctx.sessionController = installSessionController(host).controller;
  // A host whose mounted `pathFence` predates `getSessionFence`: it exposes only the
  // boundary/grant surface, so reused-session fence state cannot be read.
  host.ctx.pathFence = { setPathBoundary() {}, grantRoot() {} };
  const session = addSession(host, 'reuse-skew', { cwd: workspace });
  addAgent(host, session);

  const backend = new DshA2ABackend(host.ctx);
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map((value) => String(value)).join(' ')); };
  try {
    await backend.prepare({ sessionId: session.id });
  } finally {
    console.warn = original;
  }

  const skewWarnings = warnings.filter((line) => line.includes('version skew'));
  assert.equal(skewWarnings.length, 1, 'exactly one version-skew warning must be emitted');
});
