# @1agents/dsh-path-fence

Independent DeepSeek Harness path-fence plugin. It is a **private** workspace
package with **zero runtime dependencies** (Node 22 built-ins only) and talks to
Cordis through structural TypeScript interfaces, so it builds, typechecks and
tests even when DeepSeek Harness is not linked.

## What it provides

- **1A — unified path fence** (`src/roots.ts`, `src/tool-fence.ts`): canonical
  path normalization (symlink / `../..` escape safe), strict boundary prefix
  matching with a dev+inode fallback, a high-risk host-path blacklist, and a
  `tools/pre-execute` fence for common file read/write + shell tools. Only
  sessions whose effective boundary is `strict` are affected.
- **2A — OS sandbox enhancement** (`src/sandbox-provider.ts`, entry `./sandbox`):
  `buildSeatbeltProfile` (macOS SBPL, including strict read isolation with
  protected project roots and worktree `.git` minimal grants), `buildBwrapArgs`
  (Linux, every writable root) and `PathFenceSandboxProvider` implementing
  `ctx.sandbox.confine(argv, policy, signal)`. `confine` fails closed with
  `SANDBOX_UNAVAILABLE` for `danger-full-access`/invalid modes and probes the
  backend runner (`sandbox-exec`/`bwrap`) before building argv, so a missing
  runner never reaches spawn. It honors `additionalWritableRoots`, returns real
  `runnerFailureRules` (`sandbox-exec:` / `bwrap:` fatal signatures) and the
  backend-specific `denialSignatures`.

  **Known limitation:** the Linux `bwrap` backend does not reproduce Seatbelt's
  strict protected-root read isolation, so under `strict` read isolation it
  reports `enforcement: 'partial'` (macOS Seatbelt reports `'full'`).
  `buildLandlockGrants` is an **auxiliary export**, NOT the default Linux
  execution backend — it is not wired into `confine`'s argv.
- **3A — dynamic `add-dir`** (`src/directory-tool.ts`): the
  `request_directory_access` tool with the escalation matrix (`rw` always needs a
  human; `ro` is non-escalating only inside `allowedExtraRoots`).
- **Session projection + subagent lineage** (`src/session-state.ts`): the
  `oneagents/sandbox-roots` and `oneagents/path-boundary` session events fold into
  the `oneagentsPathFence` projection; subagents inherit their ancestors' fence
  (inherit-only, never relax).

## Entry points

| Import | Purpose |
| --- | --- |
| `@1agents/dsh-path-fence` | `apply(ctx, config)` plugin + `PathFenceService` |
| `@1agents/dsh-path-fence/sandbox` | standalone `ctx.sandbox` provider (replace `id: sandbox`) |
| `@1agents/dsh-path-fence/roots` | path helpers |
| `@1agents/dsh-path-fence/session-state` | projection + lineage |
| `@1agents/dsh-path-fence/tool-fence` | pre/post-execute fence |
| `@1agents/dsh-path-fence/directory-tool` | 3A tool |

## Scripts

```sh
pnpm --filter @1agents/dsh-path-fence build
pnpm --filter @1agents/dsh-path-fence typecheck
pnpm --filter @1agents/dsh-path-fence test
```
