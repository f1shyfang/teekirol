import type { GuardDecisionService, GuardSettingsPublishResult, GuardUnitOfWork } from '@teekirol/guardrails';
import { assertPublishableGuardSettings } from '@teekirol/guardrails';
import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

/**
 * Scoped guard settings: read the active revision and publish an immutable successor.
 *
 * Publication is a compare-and-swap on the active revision and records the authenticated
 * actor. The revision number is derived from the expected current revision, so a caller
 * cannot choose one; a rollback is another validated revision. The stored `publishedAt` is
 * replaced with database time inside the publishing transaction by `@teekirol/db`.
 */

export interface PublishGuardSettingsInput {
  readonly companyId: string;
  readonly expectedRevision: number | null;
  readonly actorId: string;
  readonly limits: GuardSettingsRevision['limits'];
  readonly pii: GuardSettingsRevision['pii'];
}

export class GuardSettingsService {
  constructor(
    private readonly deps: {
      readonly store: GuardUnitOfWork;
      readonly clock: { now(): string };
      readonly decisions: GuardDecisionService;
    },
  ) {}

  async active(companyId: string): Promise<GuardSettingsRevision | null> {
    return this.deps.store.transaction(companyId, (scope) => scope.settings.readActive(companyId));
  }

  /**
   * The revision in force for a company, with `0` for a company that never published one.
   *
   * Callers that must decide under the current rules — a materialized read, for example —
   * include this number in the identity of their request, so tightening the settings produces
   * a fresh decision instead of replaying an earlier allow. A company with no revision is
   * judged by code default v1, which is revision `0`.
   */
  async activeRevision(companyId: string): Promise<number> {
    const active = await this.active(companyId);
    return active?.revision ?? 0;
  }

  async revisions(companyId: string, limit = 20): Promise<readonly GuardSettingsRevision[]> {
    return this.deps.store.transaction(companyId, (scope) => scope.settings.listRevisions(companyId, limit));
  }

  async publish(input: PublishGuardSettingsInput): Promise<GuardSettingsPublishResult> {
    const revision = assertPublishableGuardSettings({
      contractVersion: '1.0',
      companyId: input.companyId,
      revision: (input.expectedRevision ?? 0) + 1,
      // Replaced with database time in the publishing transaction.
      publishedAt: this.deps.clock.now(),
      publishedBy: { kind: 'operator', actorId: input.actorId },
      previousRevision: input.expectedRevision,
      limits: input.limits,
      pii: input.pii,
      detectorRelease: GUARD_DETECTOR_RELEASE,
    });

    return this.deps.store.transaction(input.companyId, (scope) =>
      scope.settings.publish({ revision, expectedRevision: input.expectedRevision }),
    );
  }
}
