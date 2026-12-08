import type { PolicyDecision } from '@teekirol/shared-types';

import { compareText } from './deterministic.js';
import type { CompanyPolicyDocument, EscalationDestination } from './types.js';
import { resolveEffectiveVersion } from './validation.js';

/**
 * Where a decision that cannot proceed automatically is sent.
 *
 * Escalation destinations are part of the versioned policy, so routing an approval or
 * a review is auditable next to the rules that caused it. Resolution is deterministic:
 * destinations are filtered by the decision's action, reason code and region, then
 * ordered by specificity (number of applicable constraints, most specific first) and
 * destination id.
 *
 * A decision that needs a person but matches no destination is `unrouted`. It is never
 * silently allowed: the caller must fall back to the company's default operator queue
 * and record that it did so.
 */

export interface EscalationResolutionRequest {
  readonly documents: readonly CompanyPolicyDocument[];
  readonly decision: PolicyDecision;
  readonly now: string;
  readonly region?: string;
}

export type EscalationResolution =
  | {
      readonly kind: 'routed';
      readonly destination: EscalationDestination;
      readonly policyId: string;
      readonly version: string;
    }
  | { readonly kind: 'unrouted'; readonly detail: string };

function specificity(destination: EscalationDestination): number {
  const { actions, reasonCodes, regions } = destination.appliesTo;
  return (actions?.length ?? 0) + (reasonCodes?.length ?? 0) + (regions?.length ?? 0);
}

function matches(
  destination: EscalationDestination,
  decision: PolicyDecision,
  region: string | undefined,
): boolean {
  const { actions, reasonCodes, regions } = destination.appliesTo;
  if (actions !== undefined && !actions.includes(decision.action)) return false;
  if (reasonCodes !== undefined && !reasonCodes.includes(decision.reason.code)) return false;
  if (regions !== undefined) {
    if (region === undefined || !regions.includes(region)) return false;
  }
  return true;
}

export function resolveEscalationDestination(request: EscalationResolutionRequest): EscalationResolution {
  const { decision, now, region } = request;

  if (decision.outcome === 'allow' || decision.outcome === 'deny') {
    return {
      kind: 'unrouted',
      detail: `a decision with outcome ${decision.outcome} is not escalated`,
    };
  }

  const owning = request.documents.filter((document) => document.policyId === decision.policy.policyId);
  const documents = (owning.length > 0 ? owning : request.documents)
    .slice()
    .sort((left, right) => compareText(left.policyId, right.policyId));

  const candidates: { destination: EscalationDestination; policyId: string; version: string }[] = [];
  for (const document of documents) {
    const effective = resolveEffectiveVersion(document, now);
    if (effective === null || 'conflict' in effective) continue;
    for (const destination of effective.version.escalations) {
      if (!matches(destination, decision, region)) continue;
      candidates.push({ destination, policyId: document.policyId, version: effective.version.version });
    }
  }

  if (candidates.length === 0) {
    return {
      kind: 'unrouted',
      detail: `no escalation destination in ${documents.map((document) => document.policyId).join(', ') || 'the company policy'} matches ${decision.action} with reason ${decision.reason.code}`,
    };
  }

  candidates.sort((left, right) => {
    const bySpecificity = specificity(right.destination) - specificity(left.destination);
    if (bySpecificity !== 0) return bySpecificity;
    return compareText(left.destination.destinationId, right.destination.destinationId);
  });

  const [chosen] = candidates;
  return {
    kind: 'routed',
    destination: chosen.destination,
    policyId: chosen.policyId,
    version: chosen.version,
  };
}
