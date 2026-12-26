# @1agents/acp-pm

Pure domain package implementing the `acp-pm/v1` hierarchical project management and generalized Issue/PR protocol specified in `docs/rfc/pm-issue-pr-protocol.md`.

- Zero DSH, React, or DOM dependencies.
- Uses `node:sqlite` (lazily imported, WAL fail-closed), `node:crypto`, `node:fs`, and `zod`.
- Whitelist PM Scope resolution (`resolvePmScopeRoot`) without `.git` upward collapse.
- Atomic Markdown + strict YAML Frontmatter subset persistence under `<scopeRoot>/.1agents/pm/`.
- Recursive CTE subtree queries (physical nesting + `linkedChildScopes` dashed edges + cycle guard).
- Incremental `reindex` restricted to registered whitelist scopes.
- Generalized PR kinds (`code` / `artifacts` / `report`) with canonical `deliveryDigest` and Issue↔PR linkage.
- Server-side action-level role permissions (`alice`, `pm`, `bob`, `specialist`, `interactive`, `worker`, `cr`).
- `PmEvent` hook (Phase 2 notification extension point).
- Standalone `acp-service pm` CLI core (`runPmCli`).
