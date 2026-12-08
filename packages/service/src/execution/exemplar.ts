/**
 * Deterministic, model-free Exemplar Capture & Read Store.
 *
 * Freezes a completed A2A job or a native DSH session into an immutable (`0o444`)
 * exemplar snapshot pack with noise stripped and sensitive files refused fail-closed,
 * returning a compact summary so orchestrators (Superagent / Companion) can write
 * brief business memory cards without loading raw 400k-token transcripts.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdirSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  adapters, buildSessionTrajectory, loadSession, redactTrajectoryText,
  type DelegationRecord, type SessionTrajectory,
} from '@1agents/session-reader';
import { z } from 'zod';
import type { GateEvidencePacket } from './gate-evidence.js';
import { formatGateEvidenceMarkdown } from './gate-evidence.js';
import type { LedgerAttempt, LedgerJobView } from './ledger.js';

const safeId = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/, 'Expected a safe identifier (alphanumeric, ., _, -)');
const nonEmpty = z.string().trim().min(1).max(512);
const absolutePath = z.string().min(1).max(4096).refine(
  value => path.isAbsolute(value) && !value.includes('\0'),
  'Expected an absolute local path',
);

export const exemplarConfigSchema = z.object({
  /** Directory where frozen read-only exemplar packs live. Defaults to `<stateDirectory>/exemplars`. */
  directory: absolutePath.optional(),
  /** Trusted DSH home directory used to read `sessions/<project>/<sessionId>/` and `storages/session_projcache/sessions/<sessionId>.json`. */
  dshHome: absolutePath.optional(),
  /** Real-path allowlist for caller-supplied `artifactPaths`. */
  allowedArtifactRoots: z.array(absolutePath).max(64).default([]),
  /** Max byte size of text signal artifacts copied into the frozen pack (default 256 KiB). */
  maxSnapshotBytes: z.number().int().min(1024).max(4 * 1024 * 1024).default(256 * 1024),
  /**
   * Trusted `1session` reader executable used to extract a deterministic, redacted `brief` trajectory
   * (`<reader> trajectory <sessionId> --view brief ... --json`). Omitted => capture never spawns an
   * external command and simply records `trajectoryBrief.status = "unavailable"`.
   */
  readerExecutable: z.string().min(1).max(4096).refine(
    value => !value.includes('\0'),
    'readerExecutable must not contain NUL',
  ).optional(),
  /** Character budget handed to `trajectory --max-chars` (default 24_000). */
  trajectoryMaxChars: z.number().int().min(2000).max(200_000).default(24_000),
  /** Hard wall-clock timeout for one reader invocation (default 15_000 ms). */
  trajectoryTimeoutMs: z.number().int().min(500).max(60_000).default(15_000),
  /**
   * PR-D1: read the trajectory IN PROCESS through `@1agents/session-reader` instead of spawning the
   * `1session` CLI. Only used when `readerExecutable` is NOT configured, so the documented
   * `reader_not_configured` contract for existing configs is untouched. The reader performs its own
   * all-host + cold-archive search: this flag never pins a default DSH directory (PR-T10 invariant).
   */
  inProcessTrajectory: z.boolean().optional(),
}).strict();
export type ExemplarConfigInput = z.input<typeof exemplarConfigSchema>;
export type ExemplarConfig = z.output<typeof exemplarConfigSchema>;

const exemplarSourceParamSchema = z.object({
  kind: z.enum(['job', 'dsh_session']),
  jobId: nonEmpty.optional(),
  sessionId: safeId.optional(),
  host: z.string().trim().min(1).max(128).optional(),
  cwd: absolutePath.optional(),
}).strict();

export const exemplarCaptureSchema = z.object({
  originSessionId: nonEmpty.optional(),
  source: exemplarSourceParamSchema,
  artifactPaths: z.array(absolutePath).max(128).optional(),
  annotation: z.object({
    whyWorthDistilling: z.string().trim().min(1).max(4000),
    humanRedlines: z.array(z.string().trim().min(1).max(1000)).max(32).optional(),
  }).strict(),
  businessLine: safeId.optional(),
  targetRoleId: safeId.optional(),
  exemplarId: safeId.optional(),
  /**
   * Fail closed (`trajectory_unavailable`) instead of degrading gracefully when no redacted `brief`
   * trajectory can be frozen. Defaults to `false` so existing offline callers keep working.
   */
  requireTrajectory: z.boolean().optional(),
  /**
   * PR-D1: which reader view to freeze. `brief` (default) is the compact冷启动 outline; `full` keeps
   * more turns for a deep distillation pass. The frozen file names stay `trajectory-brief.*` either
   * way so `role-distiller`'s documented read path never changes.
   */
  trajectoryView: z.enum(['brief', 'full']).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.source.kind === 'job') {
    if (!value.source.jobId) ctx.addIssue({ code: 'custom', path: ['source', 'jobId'], message: 'jobId is required when source.kind is "job"' });
    if (!value.originSessionId) ctx.addIssue({ code: 'custom', path: ['originSessionId'], message: 'originSessionId is required when source.kind is "job"' });
    if (value.source.sessionId !== undefined) ctx.addIssue({ code: 'custom', path: ['source', 'sessionId'], message: 'sessionId is not allowed when source.kind is "job"' });
    if (value.source.host !== undefined) ctx.addIssue({ code: 'custom', path: ['source', 'host'], message: 'host is not allowed when source.kind is "job"' });
    if (value.source.cwd !== undefined) ctx.addIssue({ code: 'custom', path: ['source', 'cwd'], message: 'cwd is not allowed when source.kind is "job"' });
  } else {
    if (!value.source.sessionId) ctx.addIssue({ code: 'custom', path: ['source', 'sessionId'], message: 'sessionId is required when source.kind is "dsh_session"' });
    if (value.source.jobId !== undefined) ctx.addIssue({ code: 'custom', path: ['source', 'jobId'], message: 'jobId is not allowed when source.kind is "dsh_session"' });
  }
});
export type ExemplarCaptureInput = z.input<typeof exemplarCaptureSchema>;

export const exemplarGetSchema = z.object({
  exemplarId: safeId,
}).strict();

export const exemplarListSchema = z.object({
  businessLine: safeId.optional(),
  targetRoleId: safeId.optional(),
  sourceKind: z.enum(['job', 'dsh_session']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

export const EXEMPLAR_METHODS = {
  // These three descriptions ship inside `/manifest`, so they are kept to the words an MCP client needs
  // to CHOOSE the method (source, prerequisite, selector, filters). Every payload guarantee that used
  // to be spelled out here — noise stripping, compact summary + digest, never returning the raw
  // transcript — is still enforced by the code and documented in the exemplar docs, but it would cost
  // manifest bytes on every discovery call.
  exemplar_capture: {
    description: '收藏样板：从 job 或 DSH session（需 exemplar.dshHome）冻结只读包。',
    parameters: z.toJSONSchema(exemplarCaptureSchema),
  },
  exemplar_get: {
    description: '按 exemplarId 读样板摘要与产物哈希。',
    parameters: z.toJSONSchema(exemplarGetSchema),
  },
  exemplar_list: {
    description: '列出样板索引，按业务线/角色/来源筛选。',
    parameters: z.toJSONSchema(exemplarListSchema),
  },
};

export interface ExemplarSourceRecord {
  kind: 'job' | 'dsh_session';
  jobId?: string;
  originSessionId?: string;
  targetId?: string;
  roleId?: string;
  resultRevision?: string;
  resultDigest?: string;
  sessionId?: string;
  host?: string;
  cwd?: string;
  provider?: string;
  model?: string;
  agentPreset?: string;
  title?: string;
  sessionFile?: string;
  sessionFileBytes?: number;
  sessionFileSha256?: string;
  projcacheFile?: string;
}

export interface ExemplarObservedCost {
  turns?: number;
  steps?: number;
  attempts?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  decodeTokens?: number;
  uncachedInputTokens?: number;
  outputTokens?: number;
  llmMs?: number;
  toolMs?: number;
  durationMs?: number;
}

export interface ExemplarSignalArtifact {
  name: string;
  sourcePath: string;
  bytes: number;
  sha256: string;
  copiedSnapshot: string | null;
  origin: 'job_registered' | 'caller';
}

/**
 * Compact pointer to the redacted `brief` trajectory frozen next to the exemplar.
 * Never carries the markdown body itself: `role-distiller` reads `artifacts/trajectory-brief.md`
 * from the read-only pack, and `exemplar_capture` / `exemplar_get` only return this summary.
 */
export interface ExemplarTrajectoryBrief {
  status: 'captured' | 'unavailable';
  schemaVersion?: string;
  view?: 'brief' | 'full';
  redacted?: boolean;
  redactionCount?: number;
  totalTurns?: number;
  includedTurns?: number;
  droppedNoiseEvents?: number;
  truncated?: boolean;
  /** `artifacts/trajectory-brief.md` — human-readable redacted brief. */
  markdownFile?: string;
  /** `trajectory-brief.json` — validated brief JSON at the pack root. */
  jsonFile?: string;
  /** sha256 of the frozen `trajectory-brief.json` bytes. */
  sha256?: string;
  /** Redacted short reason, only when `status === 'unavailable'`. */
  reason?: string;
}

/**
 * PR-D1: compact pointer to the frozen gate-evidence pair.
 *
 * Same rule as {@link ExemplarTrajectoryBrief}: the RPC value carries ONLY counters and file
 * pointers. `role-distiller` reads `gate-evidence.json` / `artifacts/gate-evidence.md` from the
 * read-only pack, so `exemplar_capture` / `exemplar_get` / `exemplar_list` never grow a megabyte.
 */
export interface ExemplarGateEvidenceSummary {
  status: 'captured' | 'unavailable';
  schemaVersion?: number;
  scopeKind?: 'job' | 'session';
  totalJobs?: number;
  gatedJobs?: number;
  ungatedJobs?: number;
  bounceCount?: number;
  escalationCount?: number;
  orphanJobs?: number;
  openTicketIssues?: number;
  acceptedProposals?: number;
  distillSignalCount?: number;
  /** `gate-evidence.json` — the full bounded packet at the pack root. */
  jsonFile?: 'gate-evidence.json';
  /** `artifacts/gate-evidence.md` — the human-readable rendering. */
  markdownFile?: 'artifacts/gate-evidence.md';
  /** sha256 of the frozen `gate-evidence.json` bytes. */
  sha256?: string;
  /** Machine code, only when `status === 'unavailable'`. */
  reason?: string;
}

export interface ExemplarRecord {
  schemaVersion: string;
  exemplarId: string;
  capturedAt: string;
  lifecycle: 'frozen_readonly';
  businessLine?: string;
  targetRoleId?: string;
  source: ExemplarSourceRecord;
  observedCost: ExemplarObservedCost;
  annotation: {
    whyWorthDistilling: string;
    humanRedlines: string[];
  };
  signalArtifactCount: number;
  discardedNoiseCount: number;
  signalArtifacts: ExemplarSignalArtifact[];
  discardedNoise: {
    filesCount: number;
    files: string[];
  };
  trajectoryBrief?: ExemplarTrajectoryBrief;
  /** PR-D1: compact pointer to the frozen gate-evidence pair (counters + file names only). */
  gateEvidence?: ExemplarGateEvidenceSummary;
  exemplarDir: string;
  manifestPath: string;
  digest: string;
  idempotentReplay: boolean;
}

export interface ExemplarSummary {
  exemplarId: string;
  schemaVersion: string;
  capturedAt: string;
  lifecycle: 'frozen_readonly';
  businessLine?: string;
  targetRoleId?: string;
  sourceKind: 'job' | 'dsh_session';
  signalArtifactCount: number;
  discardedNoiseCount: number;
  digest: string;
  whyWorthDistilling: string;
}

export type ExemplarErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'conflict'
  | 'dsh_home_disabled'
  | 'artifact_not_admitted'
  | 'artifact_symlink'
  | 'sensitive_artifact'
  | 'artifact_changed'
  | 'trajectory_unavailable'
  | 'corrupt_exemplar';

export class ExemplarError extends Error {
  constructor(readonly code: ExemplarErrorCode, message: string) {
    super(message);
    this.name = 'ExemplarError';
  }
}

export interface JobLookupContext {
  job: LedgerJobView;
  cwd?: string;
  jobDirectory?: string;
}

const ENV_FILE_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SENSITIVE_BASENAMES = new Set([
  '.npmrc', '.netrc', '.pypirc', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  'credentials.json', 'secrets.json', 'secrets.yaml', 'secrets.yml',
]);
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx']);
const SENSITIVE_SEGMENTS = new Set(['.git', '.1agents', '.ssh', '.gnupg', '.aws']);
/** Path segments that are never valid inside an external host-verified artifactSpace either. */
const ALWAYS_SENSITIVE_SEGMENTS = new Set(['.git', '.ssh', '.gnupg', '.aws']);

const NOISE_PATTERNS = [
  /\.expect$/i,
  /^out[_-].*\.(txt|log)$/i,
  /^audit[_-].*\.sh$/i,
  /\.(tmp|bak|swp|log)$/i,
  /^\.DS_Store$/,
  /^~/,
];

const TEXT_SNAPSHOT_EXTS = new Set([
  '.md', '.txt', '.json', '.yaml', '.yml', '.sh', '.ts', '.js', '.mjs', '.cjs', '.py', '.toml', '.csv', '.tsv',
]);

/** Frozen pack layout for the redacted `1session trajectory --view brief` output. */
const TRAJECTORY_JSON_FILE = 'trajectory-brief.json';
const TRAJECTORY_MARKDOWN_FILE = 'artifacts/trajectory-brief.md';
/** PR-D1: the frozen dual-source gate-evidence pair, next to (never inside) `exemplar.json`. */
const GATE_EVIDENCE_JSON_FILE = 'gate-evidence.json';
const GATE_EVIDENCE_MARKDOWN_FILE = 'artifacts/gate-evidence.md';
/** Bounded reader output: a brief is character-budgeted upstream, so 4 MiB is already generous. */
const TRAJECTORY_READER_MAX_BUFFER = 4 * 1024 * 1024;
/**
 * Hard ceiling for the frozen gate-evidence JSON. The packet is already bounded per list by
 * `gate-evidence.ts`; this is the last line of defence so a hostile collector cannot write a
 * multi-megabyte file into a pack that must stay cheap to read.
 */
const GATE_EVIDENCE_JSON_MAX_BYTES = 1024 * 1024;

/**
 * Row cap for the reader's own high-signal ledgers (`steps.items`, `todos.items`, `messages`,
 * `commits`). `@1agents/session-reader` already slices `messages` / `commits` / `delegations` to 20
 * (`brief`) or 100 (`full`) rows, and `steps.items` is ONE snapshot rather than a history, so 1,000 is
 * unreachable for a real session while still bounding a hostile document. Derived from the reader's own
 * full-view window so the two never drift silently.
 */
const TRAJECTORY_READER_FULL_VIEW_ROWS = 100;
const TRAJECTORY_LEDGER_MAX_ROWS = 10 * TRAJECTORY_READER_FULL_VIEW_ROWS;
/** Short machine values (`sha`, `timestamp`). Generous next to a real git sha / ISO instant. */
const TRAJECTORY_LEDGER_MAX_TOKEN_CHARS = 64;
/** One commit subject/body, already redacted by the reader. */
const TRAJECTORY_LEDGER_MAX_COMMIT_CHARS = 8 * 1024;
/**
 * PR-D1 / CR-M1: per-field caps for the reader ledgers.
 *
 * A bare `z.record(z.string(), z.unknown())` let a 5 MiB string — or an undisinfected key such as
 * `stdout` / `stderr` / `raw` — be frozen verbatim into `trajectory-brief.json`. Each ledger row is now
 * an explicit whitelist derived from `@1agents/session-reader@0.12.13`'s real types
 * (`StepSnapshot` / `TodoTrajectory` / `SessionMessageRecord` / `DelegationRecord`), and every string
 * field is bounded. Zod strips a key that is not declared here, so an unknown key is dropped at the
 * boundary instead of being copied into the pack.
 */
const TRAJECTORY_LEDGER_MAX_TITLE_CHARS = 500;
const TRAJECTORY_LEDGER_REF_MAX_CHARS = 256;
const TRAJECTORY_LEDGER_NAME_MAX_CHARS = 128;
const TRAJECTORY_LEDGER_STATUS_MAX_CHARS = 64;
const TRAJECTORY_LEDGER_SUMMARY_MAX_CHARS = 1_000;
/** The reader's own full-view delegation window is 100 rows; 200 leaves room for two windows. */
const TRAJECTORY_DELEGATION_MAX_ROWS = 200;

/** One `StepSnapshot` row (`StepItem`): a checklist entry, never free-form tool output. */
const trajectoryStepItemSchema = z.object({
  title: z.string().max(TRAJECTORY_LEDGER_MAX_TITLE_CHARS),
  status: z.string().max(TRAJECTORY_LEDGER_STATUS_MAX_CHARS),
});

/** One `TodoHistoryItem`: the deduplicated lifecycle of a single todo across the whole session. */
const trajectoryTodoItemSchema = z.object({
  title: z.string().max(TRAJECTORY_LEDGER_MAX_TITLE_CHARS),
  status: z.string().max(TRAJECTORY_LEDGER_STATUS_MAX_CHARS),
  firstTurn: z.number().int().min(0).optional(),
  lastTurn: z.number().int().min(0).optional(),
  firstEventIndex: z.number().int().min(0).optional(),
  lastEventIndex: z.number().int().min(0).optional(),
  firstSeenAt: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
  lastUpdatedAt: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
  transitions: z.array(z.string().max(TRAJECTORY_LEDGER_STATUS_MAX_CHARS)).max(64).optional(),
  inLatest: z.boolean().optional(),
});

/** One `SessionMessageRecord`: a bounded cross-session message identity, never its body. */
const trajectoryMessageSchema = z.object({
  tool: z.string().max(TRAJECTORY_LEDGER_NAME_MAX_CHARS).optional(),
  direction: z.literal('sent').optional(),
  toSessionId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  replyToMessageId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  summary: z.string().max(TRAJECTORY_LEDGER_SUMMARY_MAX_CHARS).optional(),
  expectsReply: z.boolean().optional(),
  messageId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  ok: z.boolean().optional(),
  turn: z.number().int().min(0).optional(),
  eventIndex: z.number().int().min(0).optional(),
  callId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  timestamp: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
});

/** One `DelegationRecord`: an observed outbound dispatch, never the tool arguments behind it. */
const trajectoryDelegationSchema = z.object({
  tool: z.string().max(TRAJECTORY_LEDGER_NAME_MAX_CHARS).optional(),
  method: z.string().max(TRAJECTORY_LEDGER_NAME_MAX_CHARS).optional(),
  title: z.string().max(TRAJECTORY_LEDGER_MAX_TITLE_CHARS).optional(),
  purpose: z.string().max(TRAJECTORY_LEDGER_MAX_TITLE_CHARS).optional(),
  roleId: z.string().max(TRAJECTORY_LEDGER_NAME_MAX_CHARS).optional(),
  targetId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  jobId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  ok: z.boolean().optional(),
  turn: z.number().int().min(0).optional(),
  eventIndex: z.number().int().min(0).optional(),
  callId: z.string().max(TRAJECTORY_LEDGER_REF_MAX_CHARS).optional(),
  timestamp: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
});

/**
 * Strict shape of `1session trajectory <sessionId> --view <brief|full> --no-index --json`.
 * `redacted` is deliberately validated as a boolean here and then re-checked as `=== true` so an
 * explicitly unredacted document is refused with a precise reason instead of a generic schema error.
 *
 * EXPORTED because the frozen `trajectory-brief.json` is a cross-role contract: `role-distiller` and
 * the PR-D2 regression suite must assert the SAME shape this module freezes, instead of keeping a
 * private copy that could drift.
 */
export const trajectoryBriefPayloadSchema = z.object({
  schemaVersion: z.string().trim().min(1).max(32),
  view: z.enum(['brief', 'full']),
  redacted: z.boolean(),
  redactionCount: z.number().int().min(0),
  /**
   * PR-D1 / CR-R2 M2: an explicit bounded whitelist, never `z.record(z.string(), z.unknown())`.
   *
   * The union below covers BOTH producers this module must accept: `@1agents/session-reader@0.12.13`
   * really emits `{ id, provider, workspace?, title?, createdAt?, updatedAt?, sizeBytes? }`, while the
   * existing rescue-suite stub (`exemplar-trajectory-rescue.test.ts:68`) emits `{ sessionId, provider,
   * project }`. Every field is optional because the two shapes do not share a common required key.
   * Zod strips an undeclared key, so `session.stdout` can no longer be frozen verbatim, and the caps
   * refuse a 5 MiB `title` instead of writing it into a pack that must stay cheap to read.
   */
  session: z.object({
    id: z.string().max(256).optional(),
    sessionId: z.string().max(256).optional(),
    provider: z.string().max(64).optional(),
    workspace: z.string().max(4096).optional(),
    project: z.string().max(512).optional(),
    title: z.string().max(500).optional(),
    createdAt: z.string().max(64).optional(),
    updatedAt: z.string().max(64).optional(),
    sizeBytes: z.number().int().min(0).optional(),
  }),
  stats: z.object({
    totalTurns: z.number().int().min(0),
    includedTurns: z.number().int().min(0),
    totalEvents: z.number().int().min(0),
    droppedNoiseEvents: z.number().int().min(0),
    filesChanged: z.number().int().min(0),
    commands: z.number().int().min(0),
    errors: z.number().int().min(0),
    models: z.array(z.unknown()),
  }),
  goal: z.union([z.string(), z.null()]).optional(),
  turns: z.array(z.unknown()),
  deliverables: z.array(z.unknown()),
  pitfalls: z.array(z.unknown()),
  truncated: z.boolean(),
  charBudget: z.number().int().min(0),
  charCount: z.number().int().min(0),
  markdown: z.string().min(1).max(TRAJECTORY_READER_MAX_BUFFER),
  /**
   * PR-D1: the reader's own delegation ledger, kept on the frozen payload so the gate-evidence join
   * can be replayed from the pack alone. Whitelisted and bounded by
   * {@link trajectoryDelegationSchema}; an unknown key (tool output, raw arguments) is stripped here.
   */
  delegations: z.array(trajectoryDelegationSchema).max(TRAJECTORY_DELEGATION_MAX_ROWS).optional(),
  /**
   * PR-D1 / M1: `@1agents/session-reader@0.12.13` also emits these four ledgers, and a plain `z.object`
   * would SILENTLY STRIP them from the frozen `trajectory-brief.json` — the exact class of loss this
   * round exists to stop. They are the highest-signal rows a transcript has (what was planned, what was
   * open, which sessions were messaged, which commits landed).
   *
   * CR-M1: they are now WHITELISTED row schemas with per-field caps instead of `z.record(unknown)`. A
   * loose record accepted `{ stdout: "<5 MiB>" }` and froze it verbatim; the explicit shapes below
   * reject or strip exactly that. Row counts stay bounded for the reason stated at
   * `TRAJECTORY_LEDGER_MAX_ROWS`. CR-R2 M1 finished the same tightening for `commits` (`GitCommit`),
   * the last loose row schema, so no reader ledger accepts an undeclared key any more.
   */
  steps: z.object({
    source: z.enum(['update_steps', 'todo/write']),
    items: z.array(trajectoryStepItemSchema).max(TRAJECTORY_LEDGER_MAX_ROWS),
    turn: z.number().int().min(0).optional(),
    eventIndex: z.number().int().min(0).optional(),
    timestamp: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
  }).optional(),
  todos: z.object({
    total: z.number().int().min(0),
    counts: z.record(z.string().max(TRAJECTORY_LEDGER_STATUS_MAX_CHARS), z.number().int().min(0)),
    /**
     * CR-R2 S3: REQUIRED, matching `TodoTrajectory.events` in `@1agents/session-reader@0.12.13`
     * (`{ snapshots, created, updated, closed }` cumulative counters). Both the CLI and the in-process
     * reader build it unconditionally, so a missing `events` means a hand-written stub rather than a
     * real brief — there is no observed producer that omits it, and an optional field here would hide
     * a reader regression instead of surfacing it.
     */
    events: z.record(z.string().max(TRAJECTORY_LEDGER_STATUS_MAX_CHARS), z.number().int().min(0)),
    items: z.array(trajectoryTodoItemSchema).max(TRAJECTORY_LEDGER_MAX_ROWS),
  }).optional(),
  messages: z.array(trajectoryMessageSchema).max(TRAJECTORY_LEDGER_MAX_ROWS).optional(),
  commits: z.array(z.object({
    /**
     * CR-R2 M1: aligned 1:1 with `GitCommit` in `@1agents/session-reader@0.12.13`
     * (`{ sha?: string; message: string; timestamp?: string }`). This was the last
     * `z.looseObject` in the payload: a loose row froze `stdout` / `raw` verbatim, and only a plain
     * `z.object` guarantees Zod strips every undeclared key instead of copying it into the pack.
     */
    message: z.string().max(TRAJECTORY_LEDGER_MAX_COMMIT_CHARS),
    sha: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
    timestamp: z.string().max(TRAJECTORY_LEDGER_MAX_TOKEN_CHARS).optional(),
  })).max(TRAJECTORY_LEDGER_MAX_ROWS).optional(),
});
/** Inferred reader payload: the one document both the CLI and in-process paths must satisfy. */
export type TrajectoryBriefPayload = z.infer<typeof trajectoryBriefPayloadSchema>;

interface CapturedTrajectoryBrief {
  status: 'captured';
  summary: ExemplarTrajectoryBrief;
  /** Exact frozen bytes; the summary sha256 is the hash of `jsonBytes`. */
  jsonBytes: Buffer;
  markdownBytes: Buffer;
  totalTurns: number;
  /** PR-D1: the reader's own delegation records, already redacted, for the authoritative-ledger join. */
  delegations: DelegationRecord[];
}
interface UnavailableTrajectoryBrief {
  status: 'unavailable';
  summary: ExemplarTrajectoryBrief;
}
type TrajectoryBriefExtraction = CapturedTrajectoryBrief | UnavailableTrajectoryBrief;

/**
 * PR-D1: what the gateway hands `ExemplarStore.capture` so the pack can freeze authoritative gate
 * facts next to the trajectory it just read.
 *
 * The store NEVER reads the ledger itself: it only supplies identity (which job/session this pack is
 * about, plus the trajectory's own delegation ledger) and lets the gateway do the read-only join.
 */
export interface GateEvidenceCaptureContext {
  sourceKind: 'job' | 'dsh_session';
  jobId?: string;
  originSessionId?: string;
  sessionId?: string;
  trajectoryDelegations?: DelegationRecord[];
}
export type GateEvidenceCollector =
  (context: GateEvidenceCaptureContext) => Promise<GateEvidencePacket | undefined> | GateEvidencePacket | undefined;

/** A frozen (or deliberately unavailable) gate-evidence pair, held in memory before staging. */
interface CollectedGateEvidence {
  summary: ExemplarGateEvidenceSummary;
  jsonBytes?: Buffer;
  markdownBytes?: Buffer;
}

function unavailableGateEvidence(reason: string): CollectedGateEvidence {
  return { summary: { status: 'unavailable', reason: reason.slice(0, 200) || 'gate_evidence_failed' } };
}

/**
 * Collect gate evidence with a HARD fail-open boundary.
 *
 * A gate read must never block freezing an exemplar: a throwing collector, a packet that fails to
 * serialize and an oversized packet each degrade to `status: "unavailable"` with a machine-code
 * reason. Nothing about the ledger leaks into that reason.
 */
async function collectGateEvidenceOrDegrade(
  collect: GateEvidenceCollector | undefined,
  context: GateEvidenceCaptureContext,
): Promise<CollectedGateEvidence | undefined> {
  // Legacy callers pass no collector at all: keep the pre-PR-D1 pack shape (no `gateEvidence` key).
  if (!collect) return undefined;
  let packet: GateEvidencePacket | undefined;
  try {
    packet = await collect(context);
  } catch {
    return unavailableGateEvidence('gate_evidence_failed');
  }
  if (!packet) return unavailableGateEvidence('gate_evidence_unavailable');
  let jsonBytes: Buffer;
  try {
    jsonBytes = Buffer.from(`${JSON.stringify(packet, null, 2)}\n`, 'utf8');
  } catch {
    return unavailableGateEvidence('gate_evidence_unserializable');
  }
  if (jsonBytes.byteLength > GATE_EVIDENCE_JSON_MAX_BYTES) {
    return unavailableGateEvidence('gate_evidence_too_large');
  }
  return {
    summary: {
      status: 'captured',
      schemaVersion: packet.schemaVersion,
      scopeKind: packet.scope.kind,
      totalJobs: packet.summary.totalJobs,
      gatedJobs: packet.summary.gatedJobs,
      ungatedJobs: packet.summary.ungatedJobs,
      bounceCount: packet.summary.bounceCount,
      escalationCount: packet.summary.escalationCount,
      orphanJobs: packet.summary.orphanJobs,
      openTicketIssues: packet.summary.openTicketIssues,
      acceptedProposals: packet.summary.acceptedProposals,
      distillSignalCount: packet.distillSignals.length,
      jsonFile: GATE_EVIDENCE_JSON_FILE,
      markdownFile: GATE_EVIDENCE_MARKDOWN_FILE,
      sha256: sha256Hex(jsonBytes),
    },
    jsonBytes,
    markdownBytes: Buffer.from(formatGateEvidenceMarkdown(packet), 'utf8'),
  };
}

/** Reasons are machine codes only — never stderr text, paths or credentials. */
function sanitizeTrajectoryReason(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return cleaned || 'reader_failed';
}

function unavailableTrajectoryBrief(reason: string): UnavailableTrajectoryBrief {
  return { status: 'unavailable', summary: { status: 'unavailable', reason: sanitizeTrajectoryReason(reason) } };
}

/**
 * Scrub then clip ONE free-text value; `undefined` when nothing survives.
 *
 * CR-M2: the reader redacts `title`/`purpose` when it RENDERS a trajectory, but it does NOT redact the
 * structured `jobId` (or, on the in-process path, anything at all before this module sees it). Every
 * delegation string therefore passes the deterministic credential scrubber here as well, and a scrubber
 * fault DROPS the value instead of emitting it raw (fail closed, privacy over completeness).
 */
function scrubDelegationText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let redacted: string;
  try {
    redacted = redactTrajectoryText(raw).text;
  } catch {
    return undefined;
  }
  // One line: a newline inside a field would rewrite the layout of the frozen JSON/Markdown.
  const oneLine = redacted.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  // Clip by CODE POINTS so a clipped emoji never leaves a lone surrogate behind.
  const points = Array.from(oneLine);
  return points.length <= max ? oneLine : points.slice(0, max).join('');
}

/**
 * Keep ONLY the delegation fields this repo consumes, scrubbed and bounded.
 *
 * The reader has already redacted `title`/`purpose` when it rendered its trajectory; this pass exists so
 * a hostile or future-shaped payload cannot smuggle an unbounded object (tool output, raw arguments) or
 * a credential inside `jobId` into 1ACP, the frozen pack or the gate-evidence join. Unknown keys are
 * dropped, never copied.
 *
 * EXPORTED because `gateway.ts` must project the SAME whitelist onto the `/distill-evidence` response
 * instead of echoing the reader's `delegations` array verbatim.
 */
export function sanitizeDelegations(raw: readonly unknown[] | undefined): DelegationRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: DelegationRecord[] = [];
  for (const item of raw.slice(0, TRAJECTORY_DELEGATION_MAX_ROWS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const text = (key: string, max: number): string | undefined => scrubDelegationText(record[key], max);
    const tool = text('tool', TRAJECTORY_LEDGER_NAME_MAX_CHARS);
    if (!tool) continue;
    const method = text('method', TRAJECTORY_LEDGER_NAME_MAX_CHARS);
    const title = text('title', TRAJECTORY_LEDGER_MAX_TITLE_CHARS);
    const purpose = text('purpose', TRAJECTORY_LEDGER_MAX_TITLE_CHARS);
    const roleId = text('roleId', TRAJECTORY_LEDGER_NAME_MAX_CHARS);
    const targetId = text('targetId', TRAJECTORY_LEDGER_REF_MAX_CHARS);
    const jobId = text('jobId', TRAJECTORY_LEDGER_REF_MAX_CHARS);
    const callId = text('callId', TRAJECTORY_LEDGER_REF_MAX_CHARS);
    const timestamp = text('timestamp', TRAJECTORY_LEDGER_MAX_TOKEN_CHARS);
    out.push({
      tool,
      ...(method ? { method } : {}),
      ...(title ? { title } : {}),
      ...(purpose ? { purpose } : {}),
      ...(roleId ? { roleId } : {}),
      ...(targetId ? { targetId } : {}),
      ...(jobId ? { jobId } : {}),
      ...(typeof record.ok === 'boolean' ? { ok: record.ok } : {}),
      turn: typeof record.turn === 'number' && Number.isFinite(record.turn) ? Math.max(0, Math.trunc(record.turn)) : 0,
      eventIndex: typeof record.eventIndex === 'number' && Number.isFinite(record.eventIndex) ? Math.max(0, Math.trunc(record.eventIndex)) : 0,
      ...(callId ? { callId } : {}),
      ...(timestamp ? { timestamp } : {}),
    });
  }
  return out;
}

/**
 * Serialize a VALIDATED payload for freezing, enforcing the hard byte ceiling (CR-M1).
 *
 * Both extraction routes (CLI stdout and in-process reader) funnel through this ONE function, so the
 * ceiling cannot drift between them and no path can write an unbounded `trajectory-brief.json`. The
 * compact reader stdout is re-serialized pretty-printed, which GROWS it; a 3.5 MiB compact document can
 * therefore exceed 4 MiB here even though the reader was happy.
 */
export function freezeTrajectoryPayload(
  payload: TrajectoryBriefPayload,
): { status: 'frozen'; jsonBytes: Buffer; markdownBytes: Buffer } | { status: 'refused'; reason: 'trajectory_too_large' } {
  const jsonBytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  if (jsonBytes.byteLength > TRAJECTORY_READER_MAX_BUFFER) return { status: 'refused', reason: 'trajectory_too_large' };
  return { status: 'frozen', jsonBytes, markdownBytes: Buffer.from(payload.markdown, 'utf8') };
}

function classifyReaderFailure(error: unknown): string {
  const err = error as (NodeJS.ErrnoException & { killed?: boolean }) | undefined;
  if (!err) return 'reader_failed';
  if (err.code === 'ETIMEDOUT' || err.killed === true) return 'reader_timeout';
  if (err.code === 'ENOENT') return 'reader_not_found';
  if (err.code === 'EACCES' || err.code === 'EPERM') return 'reader_not_executable';
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'reader_output_too_large';
  if (typeof err.code === 'number') return `reader_exit_${err.code}`;
  return 'reader_failed';
}

/** Async `execFile` wrapper — never uses a shell, so session ids and paths cannot be interpolated. */
function execFileText(executable: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      { timeout: timeoutMs, maxBuffer: TRAJECTORY_READER_MAX_BUFFER, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function within(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function strictlyWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function isNoiseFilename(name: string): boolean {
  return NOISE_PATTERNS.some(pattern => pattern.test(name));
}

/**
 * Judge sensitive paths relative to the matched allowed root (never scanning absolute root prefixes
 * such as `<repo>/.1agents/worktrees/...`).
 */
function isSensitiveArtifact(matchedRoot: string, canonicalFile: string): boolean {
  const name = path.basename(canonicalFile);
  const lower = name.toLowerCase();
  if (lower === '.env' || (lower.startsWith('.env.') && !ENV_FILE_TEMPLATES.has(lower))) return true;
  if (SENSITIVE_BASENAMES.has(lower)) return true;
  if (SENSITIVE_EXTS.has(path.extname(lower))) return true;
  const rel = path.relative(matchedRoot, canonicalFile);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts.some(part => SENSITIVE_SEGMENTS.has(part));
}

/**
 * Verify `filePath` is a real file inside one of `roots` with no symlink segment below the matched root.
 */
async function resolveScopedFile(roots: string[], filePath: string): Promise<{ canonical: string; matchedRoot: string }> {
  let canonical: string;
  try {
    canonical = await realpath(filePath);
  } catch {
    throw new ExemplarError('not_found', `Artifact file does not exist: ${filePath}`);
  }
  const matchedRoot = roots.find(root => strictlyWithin(root, canonical));
  if (!matchedRoot) {
    throw new ExemplarError('artifact_not_admitted', `Artifact path is outside admitted roots: ${filePath}`);
  }
  let current = filePath;
  for (;;) {
    const info = await lstat(current).catch(() => undefined);
    if (!info) throw new ExemplarError('not_found', `Artifact path not found: ${filePath}`);
    if (info.isSymbolicLink()) {
      throw new ExemplarError('artifact_symlink', `Refusing symlink in artifact path: ${filePath}`);
    }
    const parent = path.dirname(current);
    const parentReal = await realpath(parent).catch(() => undefined);
    if (parentReal === matchedRoot) break;
    if (parent === current) {
      throw new ExemplarError('artifact_not_admitted', `Artifact path is outside admitted roots: ${filePath}`);
    }
    current = parent;
  }
  return { canonical, matchedRoot };
}

async function hashAndOptionalSnapshot(
  canonicalPath: string,
  maxSnapshotBytes: number,
  captureContent: boolean,
): Promise<{ bytes: number; sha256: string; content?: Buffer }> {
  const handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new ExemplarError('invalid_input', `Artifact is not a regular file: ${canonicalPath}`);
    }
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let collected = 0;
    const shouldCollect = captureContent && before.size <= maxSnapshotBytes;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      if (shouldCollect && collected + buf.length <= maxSnapshotBytes) {
        chunks.push(buf);
        collected += buf.length;
      }
    }
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new ExemplarError('artifact_changed', `Artifact changed during capture: ${canonicalPath}`);
    }
    const content = shouldCollect && collected === after.size ? Buffer.concat(chunks) : undefined;
    return { bytes: after.size, sha256: hash.digest('hex'), ...(content ? { content } : {}) };
  } finally {
    await handle.close();
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter(k => rec[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

/**
 * Content-identity fingerprint for idempotent replay / conflict detection.
 * Intentionally covers content dimensions (source identity, annotation, signal hashes, discarded noise)
 * and excludes volatile telemetry (`observedCost` / projcache counters).
 */
function idempotencyFingerprint(record: {
  businessLine?: string;
  targetRoleId?: string;
  source: { kind: 'job' | 'dsh_session'; jobId?: string; originSessionId?: string; sessionId?: string; resultDigest?: string; sessionFileSha256?: string };
  annotation: { whyWorthDistilling: string; humanRedlines: string[] };
  signalArtifacts: Array<{ sha256: string; name: string }>;
  discardedNoise: { files: string[] };
}): string {
  return sha256Hex(canonicalJson({
    businessLine: record.businessLine ?? null,
    targetRoleId: record.targetRoleId ?? null,
    sourceKind: record.source.kind,
    jobId: record.source.jobId ?? null,
    originSessionId: record.source.originSessionId ?? null,
    sessionId: record.source.sessionId ?? null,
    resultDigest: record.source.resultDigest ?? null,
    sessionFileSha256: record.source.sessionFileSha256 ?? null,
    whyWorthDistilling: record.annotation.whyWorthDistilling,
    humanRedlines: [...record.annotation.humanRedlines],
    signals: [...record.signalArtifacts].map(a => `${a.name}:${a.sha256}`).sort(),
    noise: [...record.discardedNoise.files].sort(),
  }));
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return cleaned || 'exemplar';
}

function deriveExemplarId(input: z.output<typeof exemplarCaptureSchema>, now: Date): string {
  if (input.exemplarId) return input.exemplarId;
  const slug = sanitizeSlug(input.targetRoleId ?? input.businessLine ?? 'exemplar');
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const rawSource = input.source.kind === 'job'
    ? input.source.jobId!
    : input.source.sessionId!.replace(/^session-/, '');
  const shortSource = sanitizeSlug(rawSource).slice(0, 12) || 'src';
  return `${slug}-${y}${m}${d}-${shortSource}`;
}

function sanitizeSnapshotName(rawName: string, usedNames: Set<string>): string {
  const base = path.basename(rawName).replace(/[\0/\\]/g, '_') || 'artifact';
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let idx = 2;
  while (usedNames.has(`${stem}-${idx}${ext}`)) idx += 1;
  const unique = `${stem}-${idx}${ext}`;
  usedNames.add(unique);
  return unique;
}

function parseNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Tolerant reader for `exemplar.json#trajectoryBrief`.
 * Exemplar packs written before Batch 3B have no such key at all and must keep loading unchanged,
 * so anything unexpected is simply dropped instead of failing the pack.
 */
function parseTrajectoryBrief(raw: unknown): ExemplarTrajectoryBrief | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.status !== 'captured' && rec.status !== 'unavailable') return undefined;

  const brief: ExemplarTrajectoryBrief = { status: rec.status };
  if (typeof rec.schemaVersion === 'string' && rec.schemaVersion) brief.schemaVersion = rec.schemaVersion.slice(0, 32);
  if (rec.view === 'brief' || rec.view === 'full') brief.view = rec.view;
  if (typeof rec.redacted === 'boolean') brief.redacted = rec.redacted;
  if (typeof rec.truncated === 'boolean') brief.truncated = rec.truncated;
  for (const key of ['redactionCount', 'totalTurns', 'includedTurns', 'droppedNoiseEvents'] as const) {
    const value = parseNumber(rec[key]);
    if (value !== undefined) brief[key] = value;
  }
  for (const key of ['markdownFile', 'jsonFile', 'sha256', 'reason'] as const) {
    const value = rec[key];
    if (typeof value === 'string' && value) brief[key] = value.slice(0, 4096);
  }
  return brief;
}

/**
 * Tolerant reader for `exemplar.json#gateEvidence`.
 *
 * Packs written before PR-D1 have no such key and MUST keep loading unchanged, so anything
 * unexpected is dropped instead of failing the pack. Counters are non-negative integers only.
 */
function parseGateEvidence(raw: unknown): ExemplarGateEvidenceSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.status !== 'captured' && rec.status !== 'unavailable') return undefined;
  const summary: ExemplarGateEvidenceSummary = { status: rec.status };
  if (typeof rec.schemaVersion === 'number' && Number.isInteger(rec.schemaVersion) && rec.schemaVersion > 0) {
    summary.schemaVersion = rec.schemaVersion;
  }
  if (rec.scopeKind === 'job' || rec.scopeKind === 'session') summary.scopeKind = rec.scopeKind;
  for (const key of ['totalJobs', 'gatedJobs', 'ungatedJobs', 'bounceCount', 'escalationCount', 'orphanJobs',
    'openTicketIssues', 'acceptedProposals', 'distillSignalCount'] as const) {
    const value = parseNumber(rec[key]);
    if (value !== undefined) summary[key] = value;
  }
  for (const key of ['jsonFile', 'markdownFile', 'sha256', 'reason'] as const) {
    const value = rec[key];
    if (key === 'jsonFile') {
      if (value === GATE_EVIDENCE_JSON_FILE) summary.jsonFile = GATE_EVIDENCE_JSON_FILE;
    } else if (key === 'markdownFile') {
      if (value === GATE_EVIDENCE_MARKDOWN_FILE) summary.markdownFile = GATE_EVIDENCE_MARKDOWN_FILE;
    } else if (typeof value === 'string' && value) {
      summary[key] = value.slice(0, 4096);
    }
  }
  return summary;
}

function parseProjcache(raw: unknown): {
  cwd?: string;
  title?: string;
  agentPreset?: string;
  provider?: string;
  model?: string;
  observedCost: ExemplarObservedCost;
} {
  if (!raw || typeof raw !== 'object') return { observedCost: {} };
  const record = (raw as { record?: Record<string, unknown> }).record;
  if (!record || typeof record !== 'object') return { observedCost: {} };
  const identity = record.identity as Record<string, unknown> | undefined;
  const rows = record.rows as Record<string, { val?: unknown } | undefined> | undefined;

  const stats = rows?.sessionStats?.val as Record<string, unknown> | undefined;
  const tokenVal = rows?.tokenUsage?.val as Record<string, unknown> | undefined;
  const totals = tokenVal?.totals as Record<string, unknown> | undefined;
  const lastBuckets = (tokenVal?.last as Record<string, unknown> | undefined)?.buckets as Record<string, unknown> | undefined;
  const modelLast = (rows?.modelSelection?.val as Record<string, unknown> | undefined)?.lastUsed as Record<string, unknown> | undefined;

  const lastUncached = parseNumber(lastBuckets?.uncachedInputTokens);
  const lastOutput = parseNumber(lastBuckets?.outputTokens);
  const lastCacheRead = parseNumber(lastBuckets?.cacheReadTokens);
  const lastCacheWrite = parseNumber(lastBuckets?.cacheWriteTokens);
  const totalContextTokens =
    lastUncached !== undefined || lastOutput !== undefined || lastCacheRead !== undefined || lastCacheWrite !== undefined
      ? (lastUncached ?? 0) + (lastOutput ?? 0) + (lastCacheRead ?? 0) + (lastCacheWrite ?? 0)
      : undefined;

  const observedCost: ExemplarObservedCost = {};
  const turns = parseNumber(stats?.turns);
  const steps = parseNumber(stats?.steps);
  const llmMs = parseNumber(stats?.llmMs);
  const toolMs = parseNumber(stats?.toolMs);
  const decodeTokens = parseNumber(stats?.decodeTokens);
  const uncachedInputTokens = parseNumber(totals?.uncachedInputTokens);
  const outputTokens = parseNumber(totals?.outputTokens);
  const cacheReadTokens = lastCacheRead ?? parseNumber(totals?.cacheReadTokens);
  if (turns !== undefined) observedCost.turns = turns;
  if (steps !== undefined) observedCost.steps = steps;
  if (totalContextTokens !== undefined) observedCost.totalTokens = totalContextTokens;
  if (cacheReadTokens !== undefined) observedCost.cacheReadTokens = cacheReadTokens;
  if (decodeTokens !== undefined) observedCost.decodeTokens = decodeTokens;
  if (uncachedInputTokens !== undefined) observedCost.uncachedInputTokens = uncachedInputTokens;
  if (outputTokens !== undefined) observedCost.outputTokens = outputTokens;
  if (llmMs !== undefined) observedCost.llmMs = llmMs;
  if (toolMs !== undefined) observedCost.toolMs = toolMs;

  return {
    ...(typeof identity?.cwd === 'string' && path.isAbsolute(identity.cwd) ? { cwd: identity.cwd } : {}),
    ...(typeof rows?.title?.val === 'string' && rows.title.val.trim() ? { title: rows.title.val.trim().slice(0, 240) } : {}),
    ...(typeof rows?.agentPreset?.val === 'string' && rows.agentPreset.val.trim() ? { agentPreset: rows.agentPreset.val.trim() } : {}),
    ...(typeof modelLast?.provider === 'string' && modelLast.provider.trim() ? { provider: modelLast.provider.trim() } : {}),
    ...(typeof modelLast?.model === 'string' && modelLast.model.trim() ? { model: modelLast.model.trim() } : {}),
    observedCost,
  };
}

function extractJobRegisteredArtifactPaths(job: LedgerJobView): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const collect = (artifacts: unknown[] | undefined) => {
    for (const item of artifacts ?? []) {
      if (!item || typeof item !== 'object') continue;
      const p = (item as { path?: unknown }).path;
      if (typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0') && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  };
  collect(job.result?.resultArtifacts);
  const latestAttempt = job.attempts.find(a => a.attemptId === job.currentAttemptId) ?? job.attempts.at(-1);
  collect(latestAttempt?.result?.resultArtifacts);
  return out;
}

function extractJobObservedCost(job: LedgerJobView): ExemplarObservedCost {
  const attempts = job.attempts.length;
  let durationMs: number | undefined;
  const startStr = job.createdAt ?? job.attempts[0]?.createdAt ?? undefined;
  const endStr = job.result?.observedAt ?? job.updatedAt;
  if (startStr && endStr) {
    const start = Date.parse(startStr);
    const end = Date.parse(endStr);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) durationMs = end - start;
  }
  return {
    attempts,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function extractAttemptRouting(attempt?: LedgerAttempt): { provider?: string; model?: string } {
  const selected = attempt?.routing?.selected;
  if (selected?.provider || selected?.model) {
    return {
      ...(selected.provider ? { provider: selected.provider } : {}),
      ...(selected.model ? { model: selected.model } : {}),
    };
  }
  const snap = attempt?.targetSnapshot;
  const provider = typeof snap?.provider === 'string' ? snap.provider : undefined;
  const model = typeof snap?.model === 'string' ? snap.model : undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * In-process trajectory read through `@1agents/session-reader` (PR-D1).
 *
 * RESPONSIBILITY SPLIT — load-bearing, same as PR-T10:
 *
 *   `@1agents/session-reader` owns the READ side. It locates the transcript across every supported
 *   host (DSH hot store, DSH cold archive, Claude Code, Codex, Antigravity, Grok), decompresses the
 *   multi-frame zstd journal, parses it, redacts free text and renders the bounded trajectory view.
 *
 *   1ACP owns only the OPTIONAL directory pin (an operator/test that explicitly configured one root)
 *   and the identity check. When `sessionsDirectory` is omitted the reader performs its own all-host
 *   + cold-archive search — this helper NEVER substitutes a `defaultSessionsDirectory()`, because
 *   that would silently narrow the search to one DSH root and hide every other host (PR-T10).
 */
export interface InProcessTrajectoryOptions {
  view?: 'brief' | 'full';
  maxChars?: number;
  /**
   * An explicitly configured DSH sessions root. Honoured EXCLUSIVELY (no fallback beyond it), so a
   * test or an operator pinning one tree can never pick up a session from somewhere else.
   */
  sessionsDirectory?: string;
}

export type InProcessTrajectoryOutcome =
  | { status: 'captured'; trajectory: SessionTrajectory; delegations: DelegationRecord[] }
  | { status: 'unavailable'; reason: string };

/** Transcript file names a DSH session directory may hold, newest supported version first. */
const DSH_TRANSCRIPT_NAMES = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v2.jsonl.zstd', 'session.v2.jsonl'];
/** Bounded project-directory scan for the explicitly pinned root. */
const DSH_PROJECT_SCAN_LIMIT = 200;

/** Every spelling of one session id, validated first so a derived name is never a bad path segment. */
function inProcessSessionCandidates(sessionId: string): string[] {
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
  const wanted = new Set<string>([sessionId, bare, `session-${bare}`]);
  return [...wanted].filter(value => safeId.safeParse(value).success);
}

/**
 * Load one session from an explicitly configured DSH sessions root.
 *
 * Discovery is deliberately tiny (root → project dir → session dir → transcript) and every hop is
 * symlink-rejected and realpath-confined to the root. PARSING is entirely the reader's: the dsh
 * adapter's own `parse` produces the `NormalizedSession` 1ACP then renders a trajectory from.
 */
async function loadScopedDshSession(sessionsDirectory: string, sessionId: string) {
  const root = await realpath(sessionsDirectory).catch(() => undefined);
  if (!root) return undefined;
  const adapter = adapters.find(item => item.provider === 'dsh');
  if (!adapter) return undefined;
  const wanted = new Set(inProcessSessionCandidates(sessionId));
  if (wanted.size === 0) return undefined;
  const projects = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const projectEntry of projects.slice(0, DSH_PROJECT_SCAN_LIMIT)) {
    if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
    const projectDirectory = path.join(root, projectEntry.name);
    const projectReal = await realpath(projectDirectory).catch(() => undefined);
    if (!projectReal || !strictlyWithin(root, projectReal)) continue;
    const entries = await readdir(projectReal, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !wanted.has(entry.name)) continue;
      const sessionDirectory = path.join(projectReal, entry.name);
      for (const name of DSH_TRANSCRIPT_NAMES) {
        const file = path.join(sessionDirectory, name);
        const info = await lstat(file).catch(() => undefined);
        if (!info || !info.isFile() || info.isSymbolicLink()) continue;
        const real = await realpath(file).catch(() => undefined);
        if (!real || !strictlyWithin(root, real)) continue;
        const id = entry.name.startsWith('session-') ? entry.name.slice('session-'.length) : entry.name;
        return adapter.parse({ id, path: real, mtimeMs: info.mtimeMs, sizeBytes: info.size });
      }
    }
  }
  return undefined;
}

/**
 * Read one redacted trajectory in process. Pure read: no index write, no telemetry, no model.
 *
 * `{ useIndex: false }` is intentional — a diagnostic read must not append to the reader's SQLite
 * index (that would be a disk write behind a GET route).
 */
export async function loadInProcessTrajectory(
  sessionId: string,
  options: InProcessTrajectoryOptions = {},
): Promise<InProcessTrajectoryOutcome> {
  if (!safeId.safeParse(sessionId).success) return { status: 'unavailable', reason: 'unsafe_session_id' };
  let session;
  try {
    session = options.sessionsDirectory
      ? await loadScopedDshSession(options.sessionsDirectory, sessionId)
      : await loadSession(sessionId, { useIndex: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return { status: 'unavailable', reason: /not found/i.test(message) ? 'session_not_found' : 'session_unreadable' };
  }
  if (!session) return { status: 'unavailable', reason: 'session_not_found' };
  let trajectory: SessionTrajectory;
  try {
    trajectory = buildSessionTrajectory(session, {
      ...(options.view ? { view: options.view } : {}),
      ...(options.maxChars ? { maxChars: options.maxChars } : {}),
      // Never render an unredacted trajectory into 1ACP's memory in the first place.
      redact: true,
    });
  } catch {
    return { status: 'unavailable', reason: 'trajectory_failed' };
  }
  // Fail closed: a trajectory the reader itself marks as unredacted must never leave this function.
  if (trajectory.redacted !== true) return { status: 'unavailable', reason: 'not_redacted' };
  return {
    status: 'captured',
    trajectory,
    delegations: Array.isArray(trajectory.delegations) ? trajectory.delegations : [],
  };
}

export class ExemplarStore {
  readonly directory: string;
  private readonly config: ExemplarConfig;
  private readonly now: () => Date;

  constructor(options: { stateDirectory: string; config?: ExemplarConfigInput; now?: () => Date }) {
    if (!path.isAbsolute(options.stateDirectory)) throw new Error('Exemplar stateDirectory must be absolute');
    this.config = exemplarConfigSchema.parse(options.config ?? {});
    const targetDir = this.config.directory ?? path.join(options.stateDirectory, 'exemplars');
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    this.directory = realpathSync(targetDir);
    this.now = options.now ?? (() => new Date());
  }

  /** Locate a DSH session file and optional projcache file strictly inside real(dshHome). */
  private async locateDshSession(sessionId: string): Promise<{
    sessionFile: string;
    sessionFileBytes: number;
    sessionFileSha256: string;
    projcacheFile?: string;
    projcacheData?: ReturnType<typeof parseProjcache>;
  }> {
    if (!this.config.dshHome) {
      throw new ExemplarError('dsh_home_disabled', 'dsh_session capture requires exemplar.dshHome in the trusted gateway configuration');
    }
    const dshRoot = await realpath(this.config.dshHome).catch(() => undefined);
    if (!dshRoot) {
      throw new ExemplarError('dsh_home_disabled', `Configured exemplar.dshHome does not exist: ${this.config.dshHome}`);
    }
    const sessionsRoot = path.join(dshRoot, 'sessions');
    const sessionsRootReal = await realpath(sessionsRoot).catch(() => undefined);
    if (!sessionsRootReal || !within(dshRoot, sessionsRootReal)) {
      throw new ExemplarError('not_found', `DSH sessions directory not found under dshHome for ${sessionId}`);
    }

    let foundSessionDir: string | undefined;
    const projectDirs = await readdir(sessionsRootReal, { withFileTypes: true }).catch(() => []);
    for (const entry of projectDirs) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidateDir = path.join(sessionsRootReal, entry.name, sessionId);
      const info = await lstat(candidateDir).catch(() => undefined);
      if (info && info.isDirectory() && !info.isSymbolicLink()) {
        const realCandidate = await realpath(candidateDir).catch(() => undefined);
        if (realCandidate && strictlyWithin(sessionsRootReal, realCandidate)) {
          foundSessionDir = realCandidate;
          break;
        }
      }
    }
    if (!foundSessionDir) {
      throw new ExemplarError('not_found', `DSH session not found: ${sessionId}`);
    }

    const candidates = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl.zstd', 'session.jsonl'];
    let sessionFile: string | undefined;
    for (const fileName of candidates) {
      const full = path.join(foundSessionDir, fileName);
      const info = await lstat(full).catch(() => undefined);
      if (info && info.isFile() && !info.isSymbolicLink()) {
        sessionFile = full;
        break;
      }
    }
    if (!sessionFile) {
      throw new ExemplarError('not_found', `No session transcript file found in ${foundSessionDir}`);
    }
    const hashed = await hashAndOptionalSnapshot(sessionFile, 0, false);

    // Optional projcache metadata
    let projcacheFile: string | undefined;
    let projcacheData: ReturnType<typeof parseProjcache> | undefined;
    const projcacheCandidate = path.join(dshRoot, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
    const pcInfo = await lstat(projcacheCandidate).catch(() => undefined);
    if (pcInfo && pcInfo.isFile() && !pcInfo.isSymbolicLink() && pcInfo.size <= 16 * 1024 * 1024) {
      const pcReal = await realpath(projcacheCandidate).catch(() => undefined);
      if (pcReal && strictlyWithin(dshRoot, pcReal)) {
        try {
          const parsed = JSON.parse(await readFile(pcReal, 'utf8'));
          projcacheFile = pcReal;
          projcacheData = parseProjcache(parsed);
        } catch {
          // Corrupt or half-written projcache must not break deterministic capture of the session file itself.
        }
      }
    }

    return {
      sessionFile,
      sessionFileBytes: hashed.bytes,
      sessionFileSha256: hashed.sha256,
      ...(projcacheFile ? { projcacheFile } : {}),
      ...(projcacheData ? { projcacheData } : {}),
    };
  }

/**
 * Deterministically extract a redacted trajectory through the trusted `1session` reader.
 * Pure read: nothing is written here. Any failure degrades to an `unavailable` summary whose
 * reason is a machine code, never stderr text, so credentials cannot leak into the manifest.
 */
  private async extractTrajectoryBrief(sessionId: string | undefined, view: 'brief' | 'full'): Promise<TrajectoryBriefExtraction> {
    if (!sessionId) return unavailableTrajectoryBrief('no_session_id');
    if (!safeId.safeParse(sessionId).success) return unavailableTrajectoryBrief('unsafe_session_id');
    const executable = this.config.readerExecutable;
    // PR-D1: with no CLI configured, an operator may opt into the in-process reader. The default
    // stays "unavailable / reader_not_configured" so every pre-existing config keeps its contract.
    if (!executable) {
      if (this.config.inProcessTrajectory !== true) return unavailableTrajectoryBrief('reader_not_configured');
      return this.extractTrajectoryInProcess(sessionId, view);
    }

    const readerArgs = [
      'trajectory', sessionId,
      '--view', view,
      '--max-chars', String(this.config.trajectoryMaxChars),
      '--no-index',
      '--json',
    ];
    const lower = executable.toLowerCase();
    const isScript = lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs');

    let stdout: string;
    try {
      // Never `shell: true`: the executable and the session id are separate argv entries.
      stdout = await execFileText(
        isScript ? process.execPath : executable,
        isScript ? [executable, ...readerArgs] : readerArgs,
        this.config.trajectoryTimeoutMs,
      );
    } catch (error) {
      return unavailableTrajectoryBrief(classifyReaderFailure(error));
    }

    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      return unavailableTrajectoryBrief('invalid_json');
    }
    const parsed = trajectoryBriefPayloadSchema.safeParse(raw);
    if (!parsed.success) return unavailableTrajectoryBrief('schema_invalid');
    // Fail closed: a trajectory the reader itself marks as unredacted must never reach the pack.
    if (parsed.data.redacted !== true) return unavailableTrajectoryBrief('not_redacted');
    // CR-M1: hard byte ceiling. An oversized document degrades instead of freezing unbounded JSON.
    const frozen = freezeTrajectoryPayload(parsed.data);
    if (frozen.status !== 'frozen') return unavailableTrajectoryBrief(frozen.reason);
    const { jsonBytes, markdownBytes } = frozen;
    return {
      status: 'captured',
      jsonBytes,
      markdownBytes,
      totalTurns: parsed.data.stats.totalTurns,
      delegations: sanitizeDelegations(parsed.data.delegations),
      summary: {
        status: 'captured',
        schemaVersion: parsed.data.schemaVersion,
        view,
        redacted: true,
        redactionCount: parsed.data.redactionCount,
        totalTurns: parsed.data.stats.totalTurns,
        includedTurns: parsed.data.stats.includedTurns,
        droppedNoiseEvents: parsed.data.stats.droppedNoiseEvents,
        truncated: parsed.data.truncated,
        markdownFile: TRAJECTORY_MARKDOWN_FILE,
        jsonFile: TRAJECTORY_JSON_FILE,
        sha256: sha256Hex(jsonBytes),
      },
    };
  }

  /**
   * PR-D1: freeze the reader's own trajectory rendered IN PROCESS.
   *
   * The rendered object is pushed through the SAME payload schema the CLI path validates, so the
   * frozen `trajectory-brief.json` has one contract regardless of how it was produced.
   */
  private async extractTrajectoryInProcess(
    sessionId: string,
    view: 'brief' | 'full',
  ): Promise<TrajectoryBriefExtraction> {
    const outcome = await loadInProcessTrajectory(sessionId, {
      view,
      maxChars: this.config.trajectoryMaxChars,
    });
    if (outcome.status === 'unavailable') return unavailableTrajectoryBrief(outcome.reason);
    const parsed = trajectoryBriefPayloadSchema.safeParse(outcome.trajectory);
    if (!parsed.success) return unavailableTrajectoryBrief('schema_invalid');
    if (parsed.data.redacted !== true) return unavailableTrajectoryBrief('not_redacted');
    // CR-M1: the SAME ceiling as the CLI path, applied to the bytes we are about to freeze.
    const frozen = freezeTrajectoryPayload(parsed.data);
    if (frozen.status !== 'frozen') return unavailableTrajectoryBrief(frozen.reason);
    const { jsonBytes, markdownBytes } = frozen;
    return {
      status: 'captured',
      jsonBytes,
      markdownBytes,
      totalTurns: parsed.data.stats.totalTurns,
      delegations: sanitizeDelegations(outcome.delegations),
      summary: {
        status: 'captured',
        schemaVersion: parsed.data.schemaVersion,
        view: parsed.data.view,
        redacted: true,
        redactionCount: parsed.data.redactionCount,
        totalTurns: parsed.data.stats.totalTurns,
        includedTurns: parsed.data.stats.includedTurns,
        droppedNoiseEvents: parsed.data.stats.droppedNoiseEvents,
        truncated: parsed.data.truncated,
        markdownFile: TRAJECTORY_MARKDOWN_FILE,
        jsonFile: TRAJECTORY_JSON_FILE,
        sha256: sha256Hex(jsonBytes),
      },
    };
  }

  /** Read and normalize an existing frozen exemplar from disk (supports both `0.1.0-phase0` and `1.0.0`). */
  private async readExisting(exemplarId: string): Promise<ExemplarRecord> {
    safeId.parse(exemplarId);
    const dir = path.join(this.directory, exemplarId);
    const dirInfo = await lstat(dir).catch(() => undefined);
    if (!dirInfo || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      throw new ExemplarError('not_found', `Exemplar not found: ${exemplarId}`);
    }
    const realDir = await realpath(dir);
    if (!strictlyWithin(this.directory, realDir)) {
      throw new ExemplarError('not_found', `Exemplar not found: ${exemplarId}`);
    }
    const manifestPath = path.join(realDir, 'exemplar.json');
    const fileInfo = await lstat(manifestPath).catch(() => undefined);
    if (!fileInfo || !fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > 4 * 1024 * 1024) {
      throw new ExemplarError('corrupt_exemplar', `Invalid exemplar manifest for ${exemplarId}`);
    }
    const rawBytes = await readFile(manifestPath);
    const digest = sha256Hex(rawBytes);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new ExemplarError('corrupt_exemplar', `Unparseable exemplar manifest for ${exemplarId}`);
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.exemplarId !== 'string' || typeof parsed.capturedAt !== 'string') {
      throw new ExemplarError('corrupt_exemplar', `Incomplete exemplar manifest for ${exemplarId}`);
    }
    const rawSource = (parsed.source && typeof parsed.source === 'object' ? parsed.source : {}) as Record<string, unknown>;
    const sourceKind = rawSource.kind === 'job' || rawSource.kind === 'dsh_session' ? rawSource.kind : undefined;
    if (!sourceKind) throw new ExemplarError('corrupt_exemplar', `Invalid source kind in exemplar ${exemplarId}`);

    const rawAnnotation = (parsed.annotation && typeof parsed.annotation === 'object' ? parsed.annotation : {}) as Record<string, unknown>;
    const rawSignals = Array.isArray(parsed.signalArtifacts) ? parsed.signalArtifacts : [];
    const signalArtifacts: ExemplarSignalArtifact[] = rawSignals.map(item => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        name: String(rec.name ?? ''),
        sourcePath: String(rec.sourcePath ?? ''),
        bytes: typeof rec.bytes === 'number' ? rec.bytes : 0,
        sha256: String(rec.sha256 ?? ''),
        copiedSnapshot: typeof rec.copiedSnapshot === 'string' ? rec.copiedSnapshot : null,
        origin: rec.origin === 'job_registered' ? 'job_registered' : 'caller',
      };
    });

    const rawNoise = (parsed.discardedNoise && typeof parsed.discardedNoise === 'object'
      ? parsed.discardedNoise
      : {}) as Record<string, unknown>;
    const noiseFiles = Array.isArray(rawNoise.files) ? rawNoise.files.map(String) : [];
    const filesCount = typeof rawNoise.filesCount === 'number' ? rawNoise.filesCount : noiseFiles.length;

    const rawCost = (parsed.observedCost && typeof parsed.observedCost === 'object' ? parsed.observedCost : {}) as Record<string, unknown>;
    const observedCost: ExemplarObservedCost = {};
    for (const key of ['turns', 'steps', 'attempts', 'totalTokens', 'cacheReadTokens', 'decodeTokens', 'uncachedInputTokens', 'outputTokens', 'llmMs', 'toolMs', 'durationMs'] as const) {
      const n = parseNumber(rawCost[key]);
      if (n !== undefined) observedCost[key] = n;
    }
    const trajectoryBrief = parseTrajectoryBrief(parsed.trajectoryBrief);
    const gateEvidence = parseGateEvidence(parsed.gateEvidence);

    return {
      schemaVersion: typeof parsed.schemaVersion === 'string' ? parsed.schemaVersion : '1.0.0',
      exemplarId: parsed.exemplarId,
      capturedAt: parsed.capturedAt,
      lifecycle: 'frozen_readonly',
      ...(typeof parsed.businessLine === 'string' ? { businessLine: parsed.businessLine } : {}),
      ...(typeof parsed.targetRoleId === 'string' ? { targetRoleId: parsed.targetRoleId } : {}),
      source: { ...rawSource, kind: sourceKind } as ExemplarSourceRecord,
      observedCost,
      annotation: {
        whyWorthDistilling: typeof rawAnnotation.whyWorthDistilling === 'string' ? rawAnnotation.whyWorthDistilling : '',
        humanRedlines: Array.isArray(rawAnnotation.humanRedlines) ? rawAnnotation.humanRedlines.map(String) : [],
      },
      signalArtifactCount: signalArtifacts.length,
      discardedNoiseCount: filesCount,
      signalArtifacts,
      discardedNoise: { filesCount, files: noiseFiles },
      ...(trajectoryBrief ? { trajectoryBrief } : {}),
      ...(gateEvidence ? { gateEvidence } : {}),
      exemplarDir: realDir,
      manifestPath,
      digest,
      idempotentReplay: false,
    };
  }

  async get(raw: unknown): Promise<ExemplarRecord> {
    const input = exemplarGetSchema.parse(raw);
    return this.readExisting(input.exemplarId);
  }

  async list(raw: unknown): Promise<{ exemplars: ExemplarSummary[]; total: number }> {
    const input = exemplarListSchema.parse(raw ?? {});
    const limit = input.limit ?? 50;
    const entries = await readdir(this.directory, { withFileTypes: true }).catch(() => []);
    const all: ExemplarSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      if (!safeId.safeParse(entry.name).success) continue;
      let record: ExemplarRecord;
      try {
        record = await this.readExisting(entry.name);
      } catch {
        continue;
      }
      if (input.businessLine && record.businessLine !== input.businessLine) continue;
      if (input.targetRoleId && record.targetRoleId !== input.targetRoleId) continue;
      if (input.sourceKind && record.source.kind !== input.sourceKind) continue;
      all.push({
        exemplarId: record.exemplarId,
        schemaVersion: record.schemaVersion,
        capturedAt: record.capturedAt,
        lifecycle: record.lifecycle,
        ...(record.businessLine ? { businessLine: record.businessLine } : {}),
        ...(record.targetRoleId ? { targetRoleId: record.targetRoleId } : {}),
        sourceKind: record.source.kind,
        signalArtifactCount: record.signalArtifactCount,
        discardedNoiseCount: record.discardedNoiseCount,
        digest: record.digest,
        whyWorthDistilling: record.annotation.whyWorthDistilling,
      });
    }
    all.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || a.exemplarId.localeCompare(b.exemplarId));
    return { exemplars: all.slice(0, limit), total: all.length };
  }

  async capture(
    raw: unknown,
    lookupJob: (originSessionId: string, jobId: string) => JobLookupContext,
    /**
     * PR-D1: a READ-ONLY gate-evidence collector supplied by the gateway. Omitted => the pack keeps
     * its pre-PR-D1 shape (no `gateEvidence` key). Never allowed to block the freeze: a throw, an
     * unserializable packet and an oversized packet all degrade to `status: "unavailable"`.
     */
    collectGateEvidence?: GateEvidenceCollector,
  ): Promise<ExemplarRecord> {
    // --- Stage 1: Full pre-validation & deterministic collection (ZERO disk writes) ---
    const input = exemplarCaptureSchema.parse(raw);
    const now = this.now();
    const capturedAt = now.toISOString();
    const exemplarId = deriveExemplarId(input, now);

    const configuredRoots = (await Promise.all(
      this.config.allowedArtifactRoots.map(async root => {
        const real = await realpath(root).catch(() => undefined);
        if (!real) return undefined;
        const info = await stat(real).catch(() => undefined);
        return info?.isDirectory() ? real : undefined;
      }),
    )).filter((root): root is string => root !== undefined);

    let sourceRecord: ExemplarSourceRecord;
    let observedCost: ExemplarObservedCost;
    const candidateArtifacts: Array<{ filePath: string; origin: 'job_registered' | 'caller' }> = [];
    const jobAdmittedRoots: string[] = [];
    const jobRegisteredExact = new Set<string>();

    if (input.source.kind === 'job') {
      const ctx = lookupJob(input.originSessionId!, input.source.jobId!);
      const { job } = ctx;
      const latestAttempt = job.attempts.find(a => a.attemptId === job.currentAttemptId) ?? job.attempts.at(-1);
      const routing = extractAttemptRouting(latestAttempt);
      const targetSnap = latestAttempt?.targetSnapshot;
      const agentPreset = typeof targetSnap?.agentPreset === 'string' ? targetSnap.agentPreset : undefined;

      sourceRecord = {
        kind: 'job',
        jobId: job.jobId,
        originSessionId: job.originSessionId,
        targetId: job.targetId,
        ...(job.roleId ? { roleId: job.roleId } : {}),
        ...(job.result?.resultRevision ?? job.resultRevision ? { resultRevision: job.result?.resultRevision ?? job.resultRevision } : {}),
        ...(job.result?.resultDigest ? { resultDigest: job.result.resultDigest } : {}),
        ...(latestAttempt?.backendRunRef?.sessionId ? { sessionId: latestAttempt.backendRunRef.sessionId } : {}),
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
        ...(routing.provider ? { provider: routing.provider } : {}),
        ...(routing.model ? { model: routing.model } : {}),
        ...(agentPreset ? { agentPreset } : {}),
        ...(job.title ? { title: job.title } : {}),
      };
      observedCost = extractJobObservedCost(job);

      for (const candidateRoot of [ctx.jobDirectory, ctx.cwd]) {
        if (!candidateRoot) continue;
        const real = await realpath(candidateRoot).catch(() => undefined);
        if (real && (await stat(real).catch(() => undefined))?.isDirectory()) {
          jobAdmittedRoots.push(real);
        }
      }

      for (const regPath of extractJobRegisteredArtifactPaths(job)) {
        const real = await realpath(regPath).catch(() => undefined);
        if (real) {
          jobRegisteredExact.add(real);
        }
        candidateArtifacts.push({ filePath: regPath, origin: 'job_registered' });
      }
    } else {
      const located = await this.locateDshSession(input.source.sessionId!);
      const pc = located.projcacheData;
      sourceRecord = {
        kind: 'dsh_session',
        sessionId: input.source.sessionId!,
        ...(input.source.host ? { host: input.source.host } : {}),
        ...(input.source.cwd ?? pc?.cwd ? { cwd: input.source.cwd ?? pc?.cwd } : {}),
        ...(pc?.provider ? { provider: pc.provider } : {}),
        ...(pc?.model ? { model: pc.model } : {}),
        ...(pc?.agentPreset ? { agentPreset: pc.agentPreset } : {}),
        ...(pc?.title ? { title: pc.title } : {}),
        sessionFile: located.sessionFile,
        sessionFileBytes: located.sessionFileBytes,
        sessionFileSha256: located.sessionFileSha256,
        ...(located.projcacheFile ? { projcacheFile: located.projcacheFile } : {}),
      };
      observedCost = pc?.observedCost ?? {};
    }

    // Deterministic, model-free redacted brief trajectory. A `job` source can still expose the
    // worker session id recorded in `backendRunRef`, so `role-distiller` gets the process outline too.
    const trajectorySessionId = input.source.kind === 'dsh_session'
      ? input.source.sessionId
      : sourceRecord.sessionId;
    const trajectory = await this.extractTrajectoryBrief(trajectorySessionId, input.trajectoryView ?? 'brief');
    if (trajectory.status === 'unavailable' && input.requireTrajectory === true) {
      throw new ExemplarError(
        'trajectory_unavailable',
        `A redacted brief trajectory is required but unavailable (${trajectory.summary.reason ?? 'unknown'})`,
      );
    }
    // projcache is often absent for long sessions; the brief's own turn count is a deterministic fallback.
    if (trajectory.status === 'captured' && observedCost.turns === undefined) {
      observedCost = { ...observedCost, turns: trajectory.totalTurns };
    }

    // PR-D1: the second source. The gateway joins the trajectory's own delegation ledger against the
    // authoritative A2A ledger, and the result is frozen next to the trajectory (never inside
    // `exemplar.json`). Collected here, in the ZERO-write phase, so a failure can only degrade.
    const gateEvidence = await collectGateEvidenceOrDegrade(collectGateEvidence, {
      sourceKind: input.source.kind === 'job' ? 'job' : 'dsh_session',
      ...(input.source.kind === 'job'
        ? { jobId: input.source.jobId!, originSessionId: input.originSessionId! }
        : { sessionId: input.source.sessionId! }),
      // The trajectory's own delegations are the "other" half of the 1:1 join, when it produced any.
      ...(trajectory.status === 'captured' && trajectory.delegations.length > 0
        ? { trajectoryDelegations: trajectory.delegations }
        : {}),
    });

    for (const callerPath of input.artifactPaths ?? []) {
      candidateArtifacts.push({ filePath: callerPath, origin: 'caller' });
    }

    // Prefer deeper admitted roots first (e.g., `jobDirectory` before `cwd`) so files inside
    // `<cwd>/.1agents/jobs/<jobId>/` match `jobDirectory` while `<cwd>/.1agents/config/*` is caught by `cwd`.
    const admittedRoots = [...new Set([...jobAdmittedRoots, ...configuredRoots])].sort((a, b) => b.length - a.length);
    const seenCanonical = new Set<string>();
    const signalArtifacts: ExemplarSignalArtifact[] = [];
    const stagedSnapshots: Array<{ snapshotName: string; content: Buffer }> = [];
    const usedSnapshotNames = new Set<string>();
    const noiseFilesSet = new Set<string>();
    // Reserve the trajectory brief name so a caller artifact of the same name is suffixed instead of
    // silently overwriting the redacted brief inside `artifacts/`.
    if (trajectory.status === 'captured') usedSnapshotNames.add(path.basename(TRAJECTORY_MARKDOWN_FILE));
    // Same reservation for the gate-evidence Markdown: a caller artifact named `gate-evidence.md`
    // must never overwrite the frozen dual-source evidence.
    if (gateEvidence?.jsonBytes) usedSnapshotNames.add(path.basename(GATE_EVIDENCE_MARKDOWN_FILE));

    for (const candidate of candidateArtifacts) {
      // A job-registered artifact already verified by the host may live in a dedicated external artifactSpace;
      // only fall back to its parent directory when it is NOT already inside an admitted root (so a registered
      // path under `<cwd>/.1agents/config/*` still matches `cwd` and is refused as sensitive).
      let candidateRoots = admittedRoots;
      let usedExternalFallback = false;
      if (candidate.origin === 'job_registered') {
        const regReal = await realpath(candidate.filePath).catch(() => undefined);
        if (regReal && jobRegisteredExact.has(regReal) && !admittedRoots.some(root => strictlyWithin(root, regReal))) {
          candidateRoots = [path.dirname(regReal), ...admittedRoots];
          usedExternalFallback = true;
        }
      }
      const { canonical, matchedRoot } = await resolveScopedFile(candidateRoots, candidate.filePath);
      if (seenCanonical.has(canonical)) continue;
      seenCanonical.add(canonical);

      if (isSensitiveArtifact(matchedRoot, canonical)
          || (usedExternalFallback && canonical.split(path.sep).some(part => ALWAYS_SENSITIVE_SEGMENTS.has(part)))) {
        throw new ExemplarError('sensitive_artifact', `Refusing sensitive artifact path: ${candidate.filePath}`);
      }

      const name = path.basename(canonical);
      if (isNoiseFilename(name)) {
        const relNoise = path.relative(matchedRoot, canonical).split(path.sep).join('/');
        noiseFilesSet.add(relNoise && !relNoise.startsWith('..') ? relNoise : name);
        continue;
      }

      const ext = path.extname(name).toLowerCase();
      const canSnapshot = TEXT_SNAPSHOT_EXTS.has(ext);
      const hashed = await hashAndOptionalSnapshot(canonical, this.config.maxSnapshotBytes, canSnapshot);
      let copiedSnapshot: string | null = null;
      if (hashed.content) {
        const snapshotName = sanitizeSnapshotName(name, usedSnapshotNames);
        stagedSnapshots.push({ snapshotName, content: hashed.content });
        copiedSnapshot = `artifacts/${snapshotName}`;
      }
      signalArtifacts.push({
        name,
        sourcePath: canonical,
        bytes: hashed.bytes,
        sha256: hashed.sha256,
        copiedSnapshot,
        origin: candidate.origin === 'job_registered' || jobRegisteredExact.has(canonical) ? 'job_registered' : 'caller',
      });
    }

    const discardedNoiseFiles = [...noiseFilesSet].sort();
    const humanRedlines = input.annotation.humanRedlines ?? [];
    const annotation = {
      whyWorthDistilling: input.annotation.whyWorthDistilling,
      humanRedlines,
    };

    const targetDir = path.join(this.directory, exemplarId);
    if (!strictlyWithin(this.directory, targetDir)) {
      throw new ExemplarError('invalid_input', `Invalid exemplarId: ${exemplarId}`);
    }

    const expectedFingerprint = idempotencyFingerprint({
      businessLine: input.businessLine,
      targetRoleId: input.targetRoleId,
      source: sourceRecord,
      annotation,
      signalArtifacts,
      discardedNoise: { files: discardedNoiseFiles },
    });

    // Check existing exemplar BEFORE creating staging dir (idempotent replay or fail-closed conflict).
    const existingInfo = await lstat(targetDir).catch(() => undefined);
    if (existingInfo) {
      const existing = await this.readExisting(exemplarId);
      const existingFingerprint = idempotencyFingerprint(existing);
      if (existingFingerprint === expectedFingerprint) {
        // Frozen packs are immutable, so a satisfied replay can never add a missing trajectory.
        if (input.requireTrajectory === true && existing.trajectoryBrief?.status !== 'captured') {
          throw new ExemplarError(
            'conflict',
            `Exemplar "${exemplarId}" already exists without a frozen trajectory; choose a new exemplarId`,
          );
        }
        return { ...existing, idempotentReplay: true };
      }
      throw new ExemplarError(
        'conflict',
        `Exemplar "${exemplarId}" already exists with different content; choose a new exemplarId`,
      );
    }

    // --- Stage 2: Atomic staging write + read-only freeze (`0o444`) + rename ---
    const stagingDir = path.join(this.directory, `.staging-${exemplarId}-${randomUUID()}`);
    await mkdir(stagingDir, { mode: 0o700 });
    try {
      if (stagedSnapshots.length > 0) {
        const artifactsDir = path.join(stagingDir, 'artifacts');
        await mkdir(artifactsDir, { mode: 0o700 });
        for (const snap of stagedSnapshots) {
          const dest = path.join(artifactsDir, snap.snapshotName);
          await writeFile(dest, snap.content, { mode: 0o600 });
          await chmod(dest, 0o444);
        }
      }
      if (trajectory.status === 'captured') {
        // Only a validated, `redacted === true` brief reaches this branch; every failure path above
        // left nothing to write, so unredacted content can never be frozen.
        await mkdir(path.join(stagingDir, 'artifacts'), { recursive: true, mode: 0o700 });
        const trajectoryJsonPath = path.join(stagingDir, TRAJECTORY_JSON_FILE);
        await writeFile(trajectoryJsonPath, trajectory.jsonBytes, { mode: 0o600 });
        await chmod(trajectoryJsonPath, 0o444);
        const trajectoryMarkdownPath = path.join(stagingDir, TRAJECTORY_MARKDOWN_FILE);
        await writeFile(trajectoryMarkdownPath, trajectory.markdownBytes, { mode: 0o600 });
        await chmod(trajectoryMarkdownPath, 0o444);
      }
      if (gateEvidence?.jsonBytes) {
        // Same atomicity as the trajectory pair: both files land inside the staging directory and
        // only the final `rename` publishes a complete pack. `0o444` on both, so a distiller cannot
        // rewrite the evidence it is supposed to reason FROM.
        await mkdir(path.join(stagingDir, 'artifacts'), { recursive: true, mode: 0o700 });
        const gateJsonPath = path.join(stagingDir, GATE_EVIDENCE_JSON_FILE);
        await writeFile(gateJsonPath, gateEvidence.jsonBytes, { mode: 0o600 });
        await chmod(gateJsonPath, 0o444);
        if (gateEvidence.markdownBytes) {
          const gateMarkdownPath = path.join(stagingDir, GATE_EVIDENCE_MARKDOWN_FILE);
          await writeFile(gateMarkdownPath, gateEvidence.markdownBytes, { mode: 0o600 });
          await chmod(gateMarkdownPath, 0o444);
        }
      }

      const manifestPayload = {
        schemaVersion: '1.0.0' as const,
        exemplarId,
        capturedAt,
        lifecycle: 'frozen_readonly' as const,
        ...(input.businessLine ? { businessLine: input.businessLine } : {}),
        ...(input.targetRoleId ? { targetRoleId: input.targetRoleId } : {}),
        source: sourceRecord,
        observedCost,
        annotation,
        signalArtifactCount: signalArtifacts.length,
        discardedNoiseCount: discardedNoiseFiles.length,
        signalArtifacts,
        discardedNoise: {
          filesCount: discardedNoiseFiles.length,
          files: discardedNoiseFiles,
        },
        trajectoryBrief: trajectory.summary,
        // PR-D1: ONLY the compact summary. `gate-evidence.json` / `artifacts/gate-evidence.md` are
        // read from the pack by path, so `exemplar_get` never returns a megabyte of evidence.
        ...(gateEvidence ? { gateEvidence: gateEvidence.summary } : {}),
      };
      const manifestJson = `${JSON.stringify(manifestPayload, null, 2)}\n`;
      const manifestBytes = Buffer.from(manifestJson, 'utf8');
      const digest = sha256Hex(manifestBytes);
      const stagingManifest = path.join(stagingDir, 'exemplar.json');
      await writeFile(stagingManifest, manifestBytes, { mode: 0o600 });
      await chmod(stagingManifest, 0o444);

      try {
        await rename(stagingDir, targetDir);
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
          const existing = await this.readExisting(exemplarId);
          if (idempotencyFingerprint(existing) === expectedFingerprint) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
            if (input.requireTrajectory === true && existing.trajectoryBrief?.status !== 'captured') {
              throw new ExemplarError(
                'conflict',
                `Exemplar "${exemplarId}" already exists without a frozen trajectory; choose a new exemplarId`,
              );
            }
            return { ...existing, idempotentReplay: true };
          }
          throw new ExemplarError(
            'conflict',
            `Exemplar "${exemplarId}" already exists with different content; choose a new exemplarId`,
          );
        }
        throw renameErr;
      }

      const finalDir = await realpath(targetDir);
      return {
        ...manifestPayload,
        exemplarDir: finalDir,
        manifestPath: path.join(finalDir, 'exemplar.json'),
        digest,
        idempotentReplay: false,
      };
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
}
