/**
 * Gateway-side frozen dispatch policy builder.
 *
 * The gateway owns every routing decision. `freezeDispatchPolicySnapshot()` in
 * `../execution/dispatch-policy.ts` is the ONLY place that computes `policyDigest`; this module only
 * turns the gateway's decision into the frozen snapshot passed to `ledger.prepare({ dispatchPolicy })`
 * and names the same digest on declared/actual routing records.
 *
 * `slotSource` (explicit / routing / fallback / default) describes WHERE the policy came from and is
 * orthogonal to `routeSource` (actual / declared) on `AttemptRoutingRecord`, which describes whether
 * a remote Task admitted the route.
 *
 * The gateway only freezes a policy when it actually made a routing decision: a resolved slot
 * (`routing`/`fallback`) or a pinned provider/model route (`explicit`). A dispatch with neither stays
 * legacy and carries NO policy, so `slotSource: 'default'` is reserved and never emitted today.
 *
 * The frozen snapshot also pins `target.configVersion` / `connectionId` / `connectionVersion`: a
 * policy belongs to the exact target configuration it was decided against. A target or connection
 * update therefore changes the digest and a continuation fails closed with `POLICY_CONFLICT`; the way
 * out is a new job (`replacesJobRef`), never a re-decided policy inside the frozen one.
 */
import {
  DISPATCH_POLICY_SCHEMA_VERSION, freezeDispatchPolicySnapshot,
  type DispatchPolicyEndpoint, type DispatchPolicyRejection, type DispatchPolicySlotSource,
  type FrozenDispatchPolicy, type FrozenDispatchPolicySnapshot,
} from '../execution/dispatch-policy.js';
export { DispatchPolicyError, dispatchPolicyFailureOf, freezeDispatchPolicySnapshot } from '../execution/dispatch-policy.js';
import type { RoutingEndpoint, RoutingSlotV2 } from '../roles/routing.js';
import type { DeliveryMode } from './job-directory.js';

export interface GatewayDispatchPolicyDecision {
  slotSource: DispatchPolicySlotSource;
  /** Resolved routing slot (routing.json or explicit routingFallback), when the gateway used one. */
  slot?: RoutingSlotV2;
  /** The initial candidate selected for this dispatch before any fallback hop ran. */
  initialPick?: RoutingEndpoint;
  peer?: { source: string; endpoint?: RoutingEndpoint; family?: string };
  deliveryMode: DeliveryMode;
  readOnly: boolean;
  lifecycleMode?: 'trial' | 'formal';
  target: { targetId: string; configVersion?: number; connectionId?: string; connectionVersion?: number };
  rejections?: DispatchPolicyRejection[];
}

function policyEndpoint(endpoint: RoutingEndpoint): DispatchPolicyEndpoint {
  return {
    provider: endpoint.provider,
    model: endpoint.model,
    ...(endpoint.deliveryMode !== undefined ? { deliveryMode: endpoint.deliveryMode } : {}),
    ...(endpoint.readOnly !== undefined ? { readOnly: endpoint.readOnly } : {}),
    ...(endpoint.family !== undefined ? { family: endpoint.family } : {}),
  };
}

/** Freeze the gateway's decisions into the single execution-side digest contract. */
export function freezeGatewayDispatchPolicy(decision: GatewayDispatchPolicyDecision): FrozenDispatchPolicy {
  const primary = decision.slot?.primary ?? decision.initialPick;
  if (!primary) {
    throw new Error('Cannot freeze a dispatch policy without a primary endpoint');
  }
  const snapshot: FrozenDispatchPolicySnapshot = {
    schemaVersion: DISPATCH_POLICY_SCHEMA_VERSION,
    slotSource: decision.slotSource,
    slot: decision.slot
      ? {
        primary: policyEndpoint(decision.slot.primary),
        fallbacks: decision.slot.fallbacks.map(policyEndpoint),
        fallbackOn: [...decision.slot.fallbackOn],
        maxFallbackDurationMs: decision.slot.maxFallbackDurationMs,
      }
      : { primary: policyEndpoint(primary), fallbacks: [], fallbackOn: [], maxFallbackDurationMs: 0 },
    peer: {
      source: decision.peer?.source ?? 'none',
      ...(decision.peer?.endpoint ? { endpoint: policyEndpoint(decision.peer.endpoint) } : {}),
      ...(decision.peer?.family ? { family: decision.peer.family } : {}),
    },
    deliveryMode: decision.deliveryMode,
    readOnly: decision.readOnly,
    ...(decision.lifecycleMode ? { lifecycleMode: decision.lifecycleMode } : {}),
    target: decision.target,
    rejections: decision.rejections ?? [],
  };
  return freezeDispatchPolicySnapshot(snapshot);
}

/** The digest shared by `dispatchPolicy`, `recordDeclaredRouting` and `accept({ routing })`. */
export function policyDigestOf(policy: FrozenDispatchPolicy | undefined): string | undefined {
  return policy?.policyDigest;
}
