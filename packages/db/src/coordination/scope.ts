/**
 * The coordination repositories, grouped under one namespace on the store scope.
 *
 * The API composition root and the workflow-engine coordinator see exactly the
 * `CoordinationScope['coordination']` interface from @teekirol/shared-types, so the
 * ports they call are the ones declared in the contracts rather than this module's
 * implementation details.
 */
import type { CoordinationScope } from '@teekirol/shared-types';

import type { RepositoryContext } from '../context.js';
import { createCoordinationCaseRepository } from './case.js';
import {
  createCoordinationAuditRepository,
  createOutreachEvidenceRepository,
  createOutreachPublicationRepository,
} from './inbox.js';
import { createOutreachConsentRepository, createOutreachDeliveryRepository } from './outreach.js';
import { createCoordinationRunRepository, createCoordinationTaskRepository } from './runs.js';

export type CoordinationRepositories = CoordinationScope['coordination'];

export function createCoordinationRepositories(context: RepositoryContext): CoordinationRepositories {
  return {
    cases: createCoordinationCaseRepository(context),
    runs: createCoordinationRunRepository(context),
    tasks: createCoordinationTaskRepository(context),
    consents: createOutreachConsentRepository(context),
    deliveries: createOutreachDeliveryRepository(context),
    evidence: createOutreachEvidenceRepository(context),
    publications: createOutreachPublicationRepository(context),
    audit: createCoordinationAuditRepository(context),
  };
}
