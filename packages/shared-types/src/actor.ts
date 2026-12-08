import { z } from 'zod';

import { permissionSchema, resourceTypeSchema, shortTextSchema, timestampSchema, uuidSchema } from './primitives.js';
import { contractVersionSchema } from './version.js';

export const actorKindSchema = z.enum(['customer', 'operator', 'system', 'service']);

/**
 * How an actor's identity was established for the current case.
 *
 * `contact_evidence` means the channel address was seen but not proven: caller ID,
 * an email address or a messaging profile is never enough to disclose account
 * details or to take a sensitive action.
 */
export const identityAssuranceSchema = z.enum([
  'unverified',
  'contact_evidence',
  'challenge_verified',
  'operator_sso',
  'service_attested',
]);

export const authorityGrantSchema = z
  .object({
    resourceType: resourceTypeSchema,
    resourceId: uuidSchema,
    permissions: z.array(permissionSchema).min(1).max(3),
  })
  .strict();

export type AuthorityGrant = z.infer<typeof authorityGrantSchema>;

/** An actor whose identity is established, with the resources it may act on. */
export const authenticatedActorSchema = z
  .object({
    contractVersion: contractVersionSchema,
    actorId: uuidSchema,
    companyId: uuidSchema,
    kind: actorKindSchema,
    displayName: shortTextSchema.optional(),
    authenticatedAt: timestampSchema,
    identityAssurance: identityAssuranceSchema,
    verificationId: uuidSchema.optional(),
    authorities: z.array(authorityGrantSchema).min(1).max(50),
  })
  .strict();

export type AuthenticatedActor = z.infer<typeof authenticatedActorSchema>;

/** True when the actor may perform `permission` on exactly that resource. */
export function hasAuthority(
  actor: AuthenticatedActor,
  resourceType: z.infer<typeof resourceTypeSchema>,
  resourceId: string,
  permission: z.infer<typeof permissionSchema>,
): boolean {
  return actor.authorities.some(
    (grant) =>
      grant.resourceType === resourceType && grant.resourceId === resourceId && grant.permissions.includes(permission),
  );
}

/** True when the actor may act on the resource or on the case that contains it. */
export function hasAuthorityForCase(
  actor: AuthenticatedActor,
  resourceType: z.infer<typeof resourceTypeSchema>,
  resourceId: string,
  caseId: string,
  permission: z.infer<typeof permissionSchema>,
): boolean {
  return (
    hasAuthority(actor, resourceType, resourceId, permission) || hasAuthority(actor, 'case', caseId, permission)
  );
}

/** Assurance levels that may disclose account detail or authorise a sensitive action. */
export function isIdentityEstablished(actor: AuthenticatedActor): boolean {
  return actor.identityAssurance === 'challenge_verified' ||
    actor.identityAssurance === 'operator_sso' ||
    actor.identityAssurance === 'service_attested';
}
