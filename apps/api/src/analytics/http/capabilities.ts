import { hasAuthority, type Permission } from '@teekirol/shared-types';

import type { OperatorPrincipal } from '../../handoffs/domain/operator.js';
import { isOperatorActor, principalIsCompanyScoped } from '../../handoffs/domain/operator.js';

/**
 * What an operator may do with Coach analytics, beyond holding an operator session.
 *
 * The vocabulary is deliberately small and every entry is a separate grant. An operator
 * session on its own grants none of them: ordinary case read/write authority does not
 * imply analytics access, and one grant never implies another.
 *
 * - `aggregate_read` reads tenant counts, the two-window comparison and the shadow ledger.
 * - `provisional_evidence` reads the detail of an unclaimed inbound message (its own evidence only).
 * - `rubric_publication` publishes a rubric version; `taxonomy_publication` publishes a taxonomy.
 * - `qa_adjudication` decides a QA assessment review; `taxonomy_adjudication` a topic override.
 * - `coaching_review` decides a coaching proposal revision.
 * - `billing_review` disposes a post-resolution hold for the shadow entitlement.
 */
export const ANALYTICS_CAPABILITIES = [
  'aggregate_read',
  'provisional_evidence',
  'rubric_publication',
  'taxonomy_publication',
  'qa_adjudication',
  'qa_dispute',
  'qa_regrade',
  'taxonomy_adjudication',
  'coaching_review',
  'coaching_author',
  'billing_review',
  'billing_adjudication',
] as const;

export type AnalyticsCapability = (typeof ANALYTICS_CAPABILITIES)[number];

/**
 * The grants one actor holds in one company.
 *
 * `provisionalMessageIds` narrows `provisional_evidence`: the grant names the unclaimed
 * messages it covers, so a provisional subject without a matching id is refused even when
 * the actor holds the capability. An empty list covers nothing.
 */
export interface AnalyticsCapabilities {
  readonly companyId: string;
  readonly actorId: string;
  readonly capabilities: readonly AnalyticsCapability[];
  readonly provisionalMessageIds: readonly string[];
}

/** No grants, which is what an actor with no fixture mapping holds. */
export function emptyAnalyticsCapabilities(companyId: string, actorId: string): AnalyticsCapabilities {
  return { companyId, actorId, capabilities: [], provisionalMessageIds: [] };
}

export function hasAnalyticsCapability(
  capabilities: AnalyticsCapabilities,
  capability: AnalyticsCapability,
): boolean {
  return capabilities.capabilities.includes(capability);
}

/** True only for the message ids the provisional grant names. */
export function provisionalMessageIsGranted(
  capabilities: AnalyticsCapabilities,
  messageId: string,
): boolean {
  return (
    hasAnalyticsCapability(capabilities, 'provisional_evidence') &&
    capabilities.provisionalMessageIds.includes(messageId)
  );
}

/**
 * The explicit fixture grant map.
 *
 * The pilot has one configured operator token per actor, so the slice maps actor ids to
 * grants in configuration instead of inventing a permission service. A map belongs to one
 * company; asking it about another company yields no grants, never a fallback entry.
 */
export interface AnalyticsFixtureGrant {
  readonly actorId: string;
  readonly capabilities: readonly AnalyticsCapability[];
  readonly provisionalMessageIds?: readonly string[];
}

export interface AnalyticsFixtureGrantMap {
  readonly companyId: string;
  readonly grants: readonly AnalyticsFixtureGrant[];
}

/** The grants this map records for one actor of its own company. */
export function capabilitiesFromFixtureGrants(
  map: AnalyticsFixtureGrantMap,
  companyId: string,
  actorId: string,
): AnalyticsCapabilities {
  if (map.companyId !== companyId) return emptyAnalyticsCapabilities(companyId, actorId);
  const grant = map.grants.find((entry) => entry.actorId === actorId);
  if (grant === undefined) return emptyAnalyticsCapabilities(companyId, actorId);
  return {
    companyId,
    actorId,
    capabilities: [...grant.capabilities],
    provisionalMessageIds: grant.provisionalMessageIds === undefined ? [] : [...grant.provisionalMessageIds],
  };
}

/** True when the principal is a company-scoped SSO operator. The guard checks this first. */
export function isScopedOperator(principal: OperatorPrincipal): boolean {
  return isOperatorActor(principal.actor) && principalIsCompanyScoped(principal);
}

function authority(principal: OperatorPrincipal, resourceType: 'case' | 'company', resourceId: string, permission: Permission): boolean {
  return hasAuthority(principal.actor, resourceType, resourceId, permission);
}

/**
 * Read authority over one case, which is what a drill-down needs.
 *
 * It is the existing operator authority model: per-case read, or read on the session's own
 * company. An aggregate grant does not stand in for it, so a reader can see permitted
 * cohort counts and only the examples from cases they may already read.
 */
export function caseReadAuthorized(principal: OperatorPrincipal, caseId: string): boolean {
  return (
    authority(principal, 'case', caseId, 'read') || authority(principal, 'company', principal.companyId, 'read')
  );
}

/** Read authority over the session's company, which aggregates are scoped to. */
export function companyReadAuthorized(principal: OperatorPrincipal): boolean {
  return authority(principal, 'company', principal.companyId, 'read');
}
