/**
 * Seed helpers shared by the PostgreSQL suites.
 *
 * The documents are built from the shared fixtures; only the case status is chosen
 * per test, because the fixtures publish a resolved case and a claim test needs one
 * that is still open.
 */
import type { CaseSnapshot } from '@teekirol/shared-types';

import type { ConciergeStore } from '../../src/index.js';

import { bookingChangeCase, bookingConfirmedSnapshot, legacyWebChatOrigin } from './fixtures.js';
import { COMPANY_A } from './harness.js';

/** Verification, open case, proposal, confirmation and policy decision for the booking pilot. */
export async function seedOpenBookingCase(
  store: ConciergeStore,
  companyId: string = COMPANY_A,
): Promise<CaseSnapshot> {
  const snapshot = bookingConfirmedSnapshot();
  const serviceCase = { ...bookingChangeCase(), companyId };
  const proposal = { ...snapshot.proposal!, companyId, caseId: serviceCase.caseId };
  const verification = { ...snapshot.verification!, companyId, caseId: serviceCase.caseId };
  const decision = { ...snapshot.decision!, companyId, caseId: serviceCase.caseId };
  const scoped: CaseSnapshot = {
    ...snapshot,
    case: serviceCase,
    proposal,
    verification,
    decision,
  };

  await store.transaction(companyId, async (scope) => {
    await scope.cases.insert(serviceCase, legacyWebChatOrigin());
    await scope.verifications.record(verification);
    await scope.cases.recordProposal(proposal);
    await scope.cases.recordDecision(decision);
  });

  return scoped;
}
