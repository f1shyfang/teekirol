import { hasAuthority, isIdentityEstablished, type AuthenticatedActor, type Permission } from '@teekirol/shared-types';

/**
 * The actor behind one operator console request.
 *
 * The principal is produced by the injected `OperatorAuthenticator` from a verified SSO
 * session; it is never read from a request body or a query parameter. `companyId` is the
 * company the session was issued for and is the only scope every port call uses.
 */
export interface OperatorPrincipal {
  readonly actor: AuthenticatedActor;
  readonly companyId: string;
  readonly sessionId: string;
}

/** Build a principal for an already-verified operator actor. */
export function operatorPrincipal(
  actor: AuthenticatedActor,
  companyId: string = actor.companyId,
  sessionId: string = `session-${actor.actorId}`,
): OperatorPrincipal {
  return { actor, companyId, sessionId };
}

/**
 * True only for an SSO-verified operator actor. A customer actor, a service actor or a
 * contact-evidence operator can never reach the operator console, and the service checks
 * this again even when the guard already ran.
 */
export function isOperatorActor(actor: AuthenticatedActor): boolean {
  return actor.kind === 'operator' && actor.identityAssurance === 'operator_sso' && isIdentityEstablished(actor);
}

/** True when the principal's actor and session agree on the company. */
export function principalIsCompanyScoped(principal: OperatorPrincipal): boolean {
  return principal.actor.companyId === principal.companyId;
}

/**
 * Authority check on the case or on the company the case belongs to. An operator may be
 * granted authority per case (the fixtures grant `case` authority) or company-wide.
 */
export function operatorHasPermission(
  principal: OperatorPrincipal,
  caseId: string,
  permission: Permission,
): boolean {
  return (
    hasAuthority(principal.actor, 'case', caseId, permission) ||
    hasAuthority(principal.actor, 'company', principal.companyId, permission)
  );
}
