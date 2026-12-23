/**
 * Execution-side contracts for the frozen DispatchPolicy produced by the gateway.
 *
 * The gateway owns every routing decision. This module only gives those decisions a durable,
 * serializable shape, a canonical digest and a fail-closed consistency check. It never re-runs
 * slot selection, fallback selection, peer-family checks or result-contract negotiation.
 */
import { createHash } from 'node:crypto';

export const DISPATCH_POLICY_SCHEMA_VERSION = 1;
export const DISPATCH_POLICY_MAX_CANONICAL_BYTES = 64 * 1024;

/**
 * Where the frozen slot came from.
 *
 * - `explicit`: the caller pinned a provider/model route.
 * - `routing`: the gateway resolved the slot from a role's `routing.json`.
 * - `fallback`: the caller declared an explicit `routingFallback` slot.
 * - `default`: RESERVED. The gateway never emits it today: a dispatch only reaches the freeze step
 *   when it has either a resolved slot (`routing`/`fallback`) or a pinned provider/model route
 *   (`explicit`). A dispatch with neither stays legacy and carries no dispatch policy at all.
 */
export const DISPATCH_POLICY_SLOT_SOURCES = ['explicit', 'routing', 'fallback', 'default'] as const;
export type DispatchPolicySlotSource = (typeof DISPATCH_POLICY_SLOT_SOURCES)[number];
export const DISPATCH_POLICY_DELIVERY_MODES = ['artifacts', 'workspace_git', 'workspace_files', 'none'] as const;
export type DispatchPolicyDeliveryMode = (typeof DISPATCH_POLICY_DELIVERY_MODES)[number];
export const DISPATCH_POLICY_LIFECYCLE_MODES = ['trial', 'formal'] as const;
export type DispatchPolicyLifecycleMode = (typeof DISPATCH_POLICY_LIFECYCLE_MODES)[number];

export type DispatchPolicyJson = string | number | boolean | null | DispatchPolicyJson[] | DispatchPolicyJsonObject;
export interface DispatchPolicyJsonObject { [key: string]: DispatchPolicyJson | undefined }

export interface DispatchPolicyEndpoint extends DispatchPolicyJsonObject {
  provider: string;
  model: string;
  deliveryMode?: DispatchPolicyDeliveryMode;
  readOnly?: boolean;
  family?: string;
}
export interface DispatchPolicySlot extends DispatchPolicyJsonObject {
  primary: DispatchPolicyEndpoint;
  fallbacks: DispatchPolicyEndpoint[];
  fallbackOn: string[];
  maxFallbackDurationMs: number;
}
export interface DispatchPolicyPeer extends DispatchPolicyJsonObject {
  source: string;
  endpoint?: DispatchPolicyEndpoint;
  family?: string;
}
export interface DispatchPolicyTarget extends DispatchPolicyJsonObject {
  targetId: string;
  /**
   * The target/connection versions are part of the frozen decision ON PURPOSE: a policy is bound to
   * the exact target configuration it was decided against. A target config or connection update
   * therefore changes the digest, and a continuation of that job fails closed with
   * `POLICY_CONFLICT` instead of silently running under a different configuration. The way out is a
   * new job (`replacesJobRef`), never a re-decided policy inside the frozen one.
   */
  configVersion?: number;
  connectionId?: string;
  connectionVersion?: number;
}
export interface DispatchPolicyRejection extends DispatchPolicyJsonObject {
  code: string;
  message: string;
  field?: string;
}

/** The frozen decision snapshot. `policyDigest` is deliberately absent here. */
export interface FrozenDispatchPolicySnapshot extends DispatchPolicyJsonObject {
  schemaVersion?: number;
  slotSource: DispatchPolicySlotSource;
  slot: DispatchPolicySlot;
  peer: DispatchPolicyPeer;
  deliveryMode: DispatchPolicyDeliveryMode;
  readOnly: boolean;
  lifecycleMode?: DispatchPolicyLifecycleMode;
  target: DispatchPolicyTarget;
  rejections: DispatchPolicyRejection[];
}

/** The gateway-to-execution contract: snapshot bytes plus the digest of those exact bytes. */
export interface FrozenDispatchPolicy extends FrozenDispatchPolicySnapshot {
  policyDigest: string;
}

export type DispatchPolicyErrorCode = 'POLICY_INVALID' | 'POLICY_DIGEST_MISMATCH' | 'POLICY_CONFLICT';
export interface DispatchPolicyFailure {
  code: DispatchPolicyErrorCode;
  message: string;
  field?: string;
  expectedDigest?: string;
  actualDigest?: string;
}

/** A structured, credential-free rejection the gateway can map to its own error envelope. */
export class DispatchPolicyError extends Error {
  readonly code: DispatchPolicyErrorCode;
  readonly failure: DispatchPolicyFailure;
  constructor(code: DispatchPolicyErrorCode, message: string, extra: Omit<DispatchPolicyFailure, 'code' | 'message'> = {}) {
    super(message);
    this.name = 'DispatchPolicyError';
    this.code = code;
    this.failure = { code, message, ...extra };
  }
  toJSON(): DispatchPolicyFailure { return this.failure; }
}

/** Extract a structured failure from any thrown policy error, for gateway-side translation. */
export function dispatchPolicyFailureOf(error: unknown): DispatchPolicyFailure | undefined {
  if (error instanceof DispatchPolicyError) return error.failure;
  if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
    const code = (error as { code: unknown }).code;
    if (code === 'POLICY_INVALID' || code === 'POLICY_DIGEST_MISMATCH' || code === 'POLICY_CONFLICT') {
      return { code, message: String((error as { message: unknown }).message) };
    }
  }
  return undefined;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const SENSITIVE_KEY = /^(token|password|secret|authorization|apiKey|accessToken|refreshToken)$/i;
const DIGEST_RE = /^[a-f0-9]{64}$/;

function invalid(field: string, message: string): never {
  throw new DispatchPolicyError('POLICY_INVALID', `${field}: ${message}`, { field });
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid('<number>', 'non-finite numbers cannot be frozen');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (isPlainObject(value)) {
    const members = Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => {
      if (SENSITIVE_KEY.test(key)) invalid(key, 'credential-like fields cannot be frozen into a dispatch policy');
      return `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
    });
    return `{${members.join(',')}}`;
  }
  invalid('<value>', 'dispatch policies must contain only JSON values');
}

/**
 * Stable canonical bytes of the decision snapshot. `policyDigest` is excluded so the digest is over
 * the frozen facts, never over itself. Key order and undefined-valued keys do not change the bytes.
 */
export function canonicalDispatchPolicy(value: FrozenDispatchPolicySnapshot | FrozenDispatchPolicy): string {
  if (!isPlainObject(value)) invalid('dispatchPolicy', 'must be an object');
  const { policyDigest: _ignored, ...snapshot } = value;
  const canonical = canonicalJson(snapshot);
  if (Buffer.byteLength(canonical, 'utf8') > DISPATCH_POLICY_MAX_CANONICAL_BYTES) {
    invalid('dispatchPolicy', `canonical snapshot exceeds ${DISPATCH_POLICY_MAX_CANONICAL_BYTES} bytes`);
  }
  return canonical;
}

/** SHA-256 of the canonical snapshot bytes, in lowercase hex. */
export function computeDispatchPolicyDigest(value: FrozenDispatchPolicySnapshot | FrozenDispatchPolicy): string {
  return createHash('sha256').update(canonicalDispatchPolicy(value)).digest('hex');
}

function assertObject(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) invalid(field, 'must be an object');
}
function assertNonemptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) invalid(field, 'must be a nonempty string');
}
function assertOptionalNonemptyString(value: unknown, field: string): void {
  if (value !== undefined) assertNonemptyString(value, field);
}
function assertEndpoint(value: unknown, field: string): void {
  assertObject(value, field);
  assertNonemptyString(value.provider, `${field}.provider`);
  assertNonemptyString(value.model, `${field}.model`);
  if (value.deliveryMode !== undefined && !DISPATCH_POLICY_DELIVERY_MODES.includes(value.deliveryMode as DispatchPolicyDeliveryMode)) {
    invalid(`${field}.deliveryMode`, 'must be a supported delivery mode');
  }
  if (value.readOnly !== undefined && typeof value.readOnly !== 'boolean') invalid(`${field}.readOnly`, 'must be a boolean');
  assertOptionalNonemptyString(value.family, `${field}.family`);
  canonicalJson(value);
}
function assertSnapshotShape(value: unknown, field = 'dispatchPolicy'): asserts value is FrozenDispatchPolicySnapshot {
  assertObject(value, field);
  if (value.schemaVersion !== undefined && (!Number.isSafeInteger(value.schemaVersion) || (value.schemaVersion as number) < 1)) {
    invalid(`${field}.schemaVersion`, 'must be a positive integer');
  }
  if (!DISPATCH_POLICY_SLOT_SOURCES.includes(value.slotSource as DispatchPolicySlotSource)) {
    invalid(`${field}.slotSource`, 'must be a supported slot source');
  }
  const slot = value.slot;
  assertObject(slot, `${field}.slot`);
  assertEndpoint(slot.primary, `${field}.slot.primary`);
  if (!Array.isArray(slot.fallbacks)) invalid(`${field}.slot.fallbacks`, 'must be an array');
  slot.fallbacks.forEach((endpoint, index) => assertEndpoint(endpoint, `${field}.slot.fallbacks[${index}]`));
  if (!Array.isArray(slot.fallbackOn) || slot.fallbackOn.some(item => typeof item !== 'string' || !item.trim())) {
    invalid(`${field}.slot.fallbackOn`, 'must be an array of nonempty strings');
  }
  if (!Number.isSafeInteger(slot.maxFallbackDurationMs) || (slot.maxFallbackDurationMs as number) < 0) {
    invalid(`${field}.slot.maxFallbackDurationMs`, 'must be a nonnegative integer');
  }
  const peer = value.peer;
  assertObject(peer, `${field}.peer`);
  assertNonemptyString(peer.source, `${field}.peer.source`);
  if (peer.endpoint !== undefined) assertEndpoint(peer.endpoint, `${field}.peer.endpoint`);
  assertOptionalNonemptyString(peer.family, `${field}.peer.family`);
  if (!DISPATCH_POLICY_DELIVERY_MODES.includes(value.deliveryMode as DispatchPolicyDeliveryMode)) {
    invalid(`${field}.deliveryMode`, 'must be a supported delivery mode');
  }
  if (typeof value.readOnly !== 'boolean') invalid(`${field}.readOnly`, 'must be a boolean');
  if (value.lifecycleMode !== undefined && !DISPATCH_POLICY_LIFECYCLE_MODES.includes(value.lifecycleMode as DispatchPolicyLifecycleMode)) {
    invalid(`${field}.lifecycleMode`, 'must be "trial" or "formal"');
  }
  const target = value.target;
  assertObject(target, `${field}.target`);
  assertNonemptyString(target.targetId, `${field}.target.targetId`);
  if (target.configVersion !== undefined && (!Number.isSafeInteger(target.configVersion) || (target.configVersion as number) < 0)) {
    invalid(`${field}.target.configVersion`, 'must be a nonnegative integer');
  }
  if (target.connectionVersion !== undefined && (!Number.isSafeInteger(target.connectionVersion) || (target.connectionVersion as number) < 0)) {
    invalid(`${field}.target.connectionVersion`, 'must be a nonnegative integer');
  }
  assertOptionalNonemptyString(target.connectionId, `${field}.target.connectionId`);
  if (!Array.isArray(value.rejections)) invalid(`${field}.rejections`, 'must be an array');
  value.rejections.forEach((rejection, index) => {
    assertObject(rejection, `${field}.rejections[${index}]`);
    assertNonemptyString(rejection.code, `${field}.rejections[${index}].code`);
    assertNonemptyString(rejection.message, `${field}.rejections[${index}].message`);
    assertOptionalNonemptyString(rejection.field, `${field}.rejections[${index}].field`);
  });
  canonicalJson(value);
}

/**
 * Gateway helper: turn a decision snapshot into the frozen object. This computes the digest only;
 * it does not decide which slot, peer or delivery mode the snapshot contains.
 */
export function freezeDispatchPolicySnapshot(snapshot: FrozenDispatchPolicySnapshot): FrozenDispatchPolicy {
  assertSnapshotShape(snapshot, 'dispatchPolicySnapshot');
  if (Object.hasOwn(snapshot, 'policyDigest')) invalid('dispatchPolicySnapshot', 'must not already carry policyDigest');
  const frozen = structuredClone(snapshot) as FrozenDispatchPolicy;
  frozen.policyDigest = computeDispatchPolicyDigest(frozen);
  return frozen;
}

/** Validate the frozen shape and prove the carried digest matches the exact snapshot bytes. */
export function validateFrozenDispatchPolicy(value: unknown): FrozenDispatchPolicy {
  assertSnapshotShape(value);
  const policy = value as FrozenDispatchPolicy;
  if (typeof policy.policyDigest !== 'string' || !DIGEST_RE.test(policy.policyDigest)) {
    invalid('policyDigest', 'must be a lowercase SHA-256 hex digest');
  }
  const actualDigest = computeDispatchPolicyDigest(policy);
  if (actualDigest !== policy.policyDigest) {
    throw new DispatchPolicyError('POLICY_DIGEST_MISMATCH', 'Frozen dispatch policy digest does not match its snapshot', {
      field: 'policyDigest', expectedDigest: policy.policyDigest, actualDigest,
    });
  }
  return structuredClone(policy);
}

/**
 * The execution consume boundary: accept a stored policy, an incoming policy, or both, and never let
 * two different frozen snapshots occupy one job/attempt. Missing policies on both sides stay missing
 * so legacy records continue to work without rewriting old bytes.
 */
export function consumeFrozenDispatchPolicy(
  stored: FrozenDispatchPolicy | undefined,
  incoming: FrozenDispatchPolicy | undefined,
): FrozenDispatchPolicy | undefined {
  if (stored === undefined && incoming === undefined) return undefined;
  if (stored === undefined) return validateFrozenDispatchPolicy(incoming);
  const frozenStored = validateFrozenDispatchPolicy(stored);
  if (incoming === undefined) return frozenStored;
  const frozenIncoming = validateFrozenDispatchPolicy(incoming);
  if (canonicalDispatchPolicy(frozenStored) !== canonicalDispatchPolicy(frozenIncoming)) {
    // Name the changed sections so the caller can tell a routing change from a target/connection
    // update (S4: a bumped `target.configVersion`/`connectionVersion` changes the digest by design).
    const changed = changedPolicySections(frozenStored, frozenIncoming);
    throw new DispatchPolicyError('POLICY_CONFLICT',
      changed.length
        ? `Frozen dispatch policy changed after it was persisted (changed: ${changed.join(', ')})`
        : 'Frozen dispatch policy changed after it was persisted', {
        field: 'dispatchPolicy', expectedDigest: frozenStored.policyDigest, actualDigest: frozenIncoming.policyDigest,
      });
  }
  return frozenStored;
}

/** The top-level sections of two frozen policies that differ (stable, sorted names). */
function changedPolicySections(stored: FrozenDispatchPolicy, incoming: FrozenDispatchPolicy): string[] {
  const sections = ['slotSource', 'slot', 'peer', 'deliveryMode', 'readOnly', 'lifecycleMode', 'target', 'rejections'] as const;
  return sections.filter(section => canonicalJson({ [section]: (stored as Record<string, unknown>)[section] })
    !== canonicalJson({ [section]: (incoming as Record<string, unknown>)[section] }));
}
