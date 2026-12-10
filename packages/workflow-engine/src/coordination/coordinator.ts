/**
 * The deterministic coordination coordinator.
 *
 * It owns the fixed dependency graph, the disclosure gate, the send boundary, the reply
 * join, publication and the maintenance sweep. It has no network path of its own: every
 * external effect goes through `OutreachTransportPort`, and every durable decision is a
 * conditional write in the store.
 *
 * Every write takes the case row's lock first and then touches the run, the intent and the
 * task, so ownership, cancellation, callback, publication and dispatch serialize on one
 * order instead of deadlocking each other. The external reads a decision depends on — the
 * policy release, the directory release and entry, the resolved destination and the current
 * authority — are resolved before the write transaction, and the transaction then re-reads
 * the durable facts and decides again.
 *
 * The ordering is the recovery story:
 *
 * 1. propose — a server-generated proposal with exact terms, its digest and the customer
 *    request that asked for it;
 * 2. consent — one transaction records the grant, the run, its two steps and the audit rows
 *    after re-checking the feature, policy, directory, verification, grant scope and case;
 * 3. dispatch — claim the step, re-gate every input, write the send intent and its stable
 *    key, claim the delivery, then call the transport outside the transaction and record the
 *    result fenced by the claim token and generation;
 * 4. ingest — deduplicate the provider event, hold a reply that beat the receipt, and match
 *    the handle, provider account, thread, directory party and merchant principal before
 *    accepting it;
 * 5. publish — once per run and result id, with the merchant attribution, under the run's
 *    own revision;
 * 6. maintain — expire consent, purge expired evidence, sweep overdue work, reconcile
 *    unknown sends by their original key, and never send a second key.
 */
import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_PERMITTED_FIELDS,
  OUTREACH_PLAN_TEMPLATE,
  OUTREACH_PURPOSE,
  OUTREACH_QUESTION,
  outreachConsentDigest,
  outreachConsentTermsSchema,
  outreachDestinationDigest,
  type CoordinationCaseGateState,
  type CoordinationCaseProjection,
  type CoordinationRun,
  type CoordinationScope,
  type OutreachConsent,
  type OutreachConsentTerms,
} from '@teekirol/shared-types';

import {
  DEFAULT_CONSENT_TTL_MS,
  DEFAULT_COORDINATION_LEASE_MS,
  DEFAULT_DIRECTORY_ID,
  DEFAULT_MAX_SEND_ATTEMPTS,
  DEFAULT_RETRY_BACKOFF_MS,
  type CoordinationDeps,
} from './deps.js';
import {
  ingestTrustedReply,
  reconcileCaseEffects,
  releaseByOperator,
  resumeBlocker,
  runAllDueWork,
  runMaintenance,
} from './dispatch.js';
import type { CoordinationContentGuardPort } from './content-guard.js';
import { assertOutreachPlan, instantiateOutreachTasks, OUTREACH_STEP_KEYS } from './plan.js';
import type {
  CoordinationClock,
  CoordinationIdSource,
  CoordinationStorePort,
  EvidenceSpecialistPort,
  OutreachAuthorityPort,
  OutreachDirectoryPort,
  OutreachPolicyPort,
  OutreachSpecialistPort,
  OutreachTransportPort,
  TrustedOutreachCallback,
} from './ports.js';
import { appendCoordinationAudit, lockCase } from './support.js';
import type {
  CancelOutreachInput,
  CancelOutreachResult,
  CaseReconcileReport,
  ConsentOutreachInput,
  ConsentOutreachResult,
  MaintenanceReport,
  OperatorReleaseInput,
  OperatorReleaseResult,
  OutreachStatusInput,
  ProposeInquiryInput,
  ProposeInquiryResult,
  ReplyIntakeResult,
} from './types.js';

export interface CoordinationCoordinatorOptions {
  readonly store: CoordinationStorePort;
  readonly clock: CoordinationClock;
  readonly ids: CoordinationIdSource;
  readonly directory: OutreachDirectoryPort;
  readonly policy: OutreachPolicyPort;
  readonly authority: OutreachAuthorityPort;
  readonly transport: OutreachTransportPort;
  readonly outreach: OutreachSpecialistPort;
  readonly evidence: EvidenceSpecialistPort;
  /**
   * Content decisions at the reply, send and publication boundaries.
   *
   * Required: a coordinator that cannot decide the content of a durable effect must not run
   * those boundaries. A guard that cannot answer fails closed at every one of them.
   */
  readonly contentGuard: CoordinationContentGuardPort;
  /** The configured provider account a send leaves from. Never an address. */
  readonly providerAccountRef: string;
  /** The directory this slice may use; one release at a time. */
  readonly directoryId?: string;
  /** Local fixture key for deriving a per-send reply handle. Never persisted. */
  readonly replyHandleKey: string;
  readonly leaseMs?: number;
  readonly consentTtlMs?: number;
  readonly maxSendAttempts?: number;
  readonly retryBackoffMs?: number;
}

class CoordinatorRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'CoordinatorRefusal';
  }
}

function isOpenCase(state: CoordinationCaseGateState, now: string): string | null {
  if (state.ownerKind === 'operator' || state.automationPaused || state.handoffOwnsCase) {
    return 'an operator owns the case, so no new inquiry may start';
  }
  if (state.status === 'closed' || state.status === 'resolved') return `the case is ${state.status}`;
  if (state.verificationStatus !== 'succeeded' || Date.parse(state.verificationExpiresAt) <= Date.parse(now)) {
    return 'the case verification is not current';
  }
  return null;
}

/**
 * A decline discloses nothing, so it does not need an unowned case — but it is still a
 * verified customer decision and needs an open case whose verification is current.
 */
function notCurrentCase(state: CoordinationCaseGateState, now: string): string | null {
  if (state.status === 'closed' || state.status === 'resolved') return `the case is ${state.status}`;
  if (state.verificationStatus !== 'succeeded') return 'the case verification is not current';
  if (Date.parse(state.verificationExpiresAt) <= Date.parse(now)) return 'the case verification expired';
  return null;
}

export class CoordinationCoordinator {
  private readonly deps: CoordinationDeps;

  constructor(options: CoordinationCoordinatorOptions) {
    assertOutreachPlan();
    if (options.replyHandleKey.trim() === '') {
      throw new TypeError('the coordination coordinator needs a reply handle key');
    }
    if (options.providerAccountRef.trim() === '') {
      throw new TypeError('the coordination coordinator needs the provider account it sends from');
    }
    this.deps = {
      store: options.store,
      clock: options.clock,
      ids: options.ids,
      directory: options.directory,
      policy: options.policy,
      authority: options.authority,
      transport: options.transport,
      outreach: options.outreach,
      evidence: options.evidence,
      contentGuard: options.contentGuard,
      providerAccountRef: options.providerAccountRef,
      directoryId: options.directoryId ?? DEFAULT_DIRECTORY_ID,
      replyHandleKey: options.replyHandleKey,
      leaseMs: options.leaseMs ?? DEFAULT_COORDINATION_LEASE_MS,
      consentTtlMs: options.consentTtlMs ?? DEFAULT_CONSENT_TTL_MS,
      maxSendAttempts: options.maxSendAttempts ?? DEFAULT_MAX_SEND_ATTEMPTS,
      retryBackoffMs: options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS,
    };
  }

  /**
   * Build and store the proposal the customer is asked to approve.
   *
   * Nothing is disclosed here. The proposal names one directory merchant in one directory
   * release, the exact subject and question, the merchant principal, the permitted fields,
   * the policy release, the digest of the address the reference resolves to and an expiry;
   * its digest binds all of them. The request id is real idempotency data: a repeat with the
   * same merchant and terms resolves to the stored proposal — including one that has since
   * closed, which is reported as the outcome it produced — and a repeat that names another
   * merchant or other terms is refused rather than reusing the key.
   */
  async propose(input: ProposeInquiryInput): Promise<ProposeInquiryResult> {
    const now = input.requestedAt ?? this.deps.clock.now();
    const deps = this.deps;

    try {
      const authority = await deps.authority.current({
        companyId: input.companyId,
        caseId: input.caseId,
        actorId: input.actorId,
        sessionBinding: input.sessionBinding,
        verificationId: input.verificationId,
        now,
      });
      if (authority.kind !== 'verified') throw new CoordinatorRefusal(authority.reason);

      const policy = await deps.policy.current({ companyId: input.companyId, purpose: OUTREACH_PURPOSE });
      if (!policy.enabled) throw new CoordinatorRefusal('the outreach feature flag is off');
      if (policy.outcome !== 'allow') throw new CoordinatorRefusal(policy.reason);

      const directoryRef = await deps.directory.current({ companyId: input.companyId, directoryId: deps.directoryId });
      if (directoryRef === null) throw new CoordinatorRefusal('no directory release is available');
      const entry = await deps.directory.resolve({
        companyId: input.companyId,
        directoryId: directoryRef.directoryId,
        directoryVersion: directoryRef.version,
        merchantRef: input.merchantRef,
      });
      if (entry === null) throw new CoordinatorRefusal('the merchant is not in the current directory release');
      if (entry.verification !== 'sandbox_verified') throw new CoordinatorRefusal('the merchant is not sandbox verified');
      const destination = await deps.directory.destination({
        companyId: input.companyId,
        directoryId: directoryRef.directoryId,
        destinationRef: entry.destinationRef,
      });
      if (destination === null) throw new CoordinatorRefusal('the merchant destination could not be resolved');

      const destinationDigest = outreachDestinationDigest(destination);
      const termsFor = (at: string): OutreachConsentTerms =>
        this.terms({
          directoryVersion: directoryRef.version,
          directoryId: directoryRef.directoryId,
          entry,
          destinationDigest,
          policyVersion: policy.policyVersion,
          expiresAt: at,
        });
      const expiresAt = new Date(Date.parse(now) + deps.consentTtlMs).toISOString();
      const terms = termsFor(expiresAt);
      const consentDigest = outreachConsentDigest(terms);

      return await deps.store.transaction(input.companyId, async (scope) => {
        const state = await lockCase(scope, input.companyId, input.caseId);
        if (state === null) throw new CoordinatorRefusal('the case does not exist in this company');

        // One customer request names one proposal for the life of the case, and that is
        // resolved first: before the open-case gate, before the one-inquiry-at-a-time gate and
        // before the case's unresolved effects. A repeat of an initiation the customer already
        // decided — or let lapse — is answered with the outcome it produced, even when the case
        // has since closed or another inquiry has taken its place. A late retry therefore
        // cannot re-open an approval prompt, and it cannot mint fresh terms.
        const existing = await scope.coordination.consents.findByRequest(
          input.companyId,
          input.caseId,
          input.requestId,
        );
        if (existing !== null) {
          // The request id names one inquiry for the life of the case, and that is what a
          // repeat is answered with. It is not a way to repurpose the key: a repeat that names
          // another merchant is a different question, so it is refused whether the stored
          // inquiry is still open or has already closed.
          if (input.merchantRef !== existing.terms.merchantRef) {
            throw new CoordinatorRefusal('the request was already used for a different merchant');
          }
          if (this.isLiveConsent(existing, now)) {
            // The display expiry is frozen when the proposal is recorded and it is part of
            // the digest, so a repeat is compared against *that* expiry rather than a new
            // one: an unchanged request resolves to the proposal it produced, while a
            // changed destination, policy release or payload still conflicts.
            if (existing.consentDigest !== outreachConsentDigest(termsFor(existing.terms.expiresAt))) {
              throw new CoordinatorRefusal('the request was already used for different terms');
            }
            return {
              kind: 'proposed' as const,
              proposalId: existing.proposalId,
              terms: existing.terms,
              consentDigest: existing.consentDigest,
              expiresAt: existing.terms.expiresAt,
            };
          }
          return {
            kind: 'closed' as const,
            proposalId: existing.proposalId,
            status: existing.status === 'active' ? 'expired' : existing.status,
            terms: existing.terms,
            consentDigest: existing.consentDigest,
            expiresAt: existing.terms.expiresAt,
            reason: this.closedReason(existing),
          };
        }

        // Everything below starts a new inquiry, so the case has to admit one.
        const refusal = isOpenCase(state, now);
        if (refusal !== null) throw new CoordinatorRefusal(refusal);

        // One inquiry at a time per verified case: a second open proposal, or a proposal
        // beside a live run, would let two disclosures race for one case.
        const openProposal = await scope.coordination.consents.findForCase(input.companyId, input.caseId);
        if (openProposal !== null && this.isLiveConsent(openProposal, now)) {
          throw new CoordinatorRefusal('this case already has an inquiry waiting for a decision');
        }
        const liveRun = await scope.coordination.runs.findLatestForCase(input.companyId, input.caseId);
        if (
          liveRun !== null &&
          (liveRun.status === 'running' || liveRun.status === 'waiting' || liveRun.status === 'needs_review')
        ) {
          throw new CoordinatorRefusal('this case already has an inquiry in progress');
        }

        // Closing an inquiry does not release an effect it may already have caused. Until the
        // case's outstanding sends are settled, a fresh proposal beside them would race a
        // message nobody has accounted for.
        const outstanding = await scope.coordination.deliveries.listOutstandingForCase(
          input.companyId,
          input.caseId,
        );
        if (outstanding.length > 0) {
          throw new CoordinatorRefusal(
            'an earlier message for this case may have been sent and must be reconciled before a new inquiry starts',
          );
        }

        const proposalId = deps.ids.uuid();
        const consent = await scope.coordination.consents.recordProposal({
          companyId: input.companyId,
          caseId: input.caseId,
          proposalId,
          requestId: input.requestId,
          terms,
          consentDigest,
          proposedAt: now,
        });
        await appendCoordinationAudit(deps, scope, {
          companyId: input.companyId,
          caseId: input.caseId,
          occurredAt: now,
          kind: 'run_proposed',
          actorId: input.actorId,
          actorKind: 'customer',
          consentDigest,
          reason: 'the server proposed one merchant question',
          detail: {
            proposalId,
            merchantRef: entry.merchantRef,
            requestId: input.requestId,
            sessionBinding: input.sessionBinding,
          },
        });

        return {
          kind: 'proposed' as const,
          proposalId: consent.proposalId,
          terms: consent.terms,
          consentDigest: consent.consentDigest,
          expiresAt: consent.terms.expiresAt,
        };
      });
    } catch (error) {
      if (error instanceof CoordinatorRefusal) return { kind: 'refused', reason: error.reason };
      throw error;
    }
  }

  /**
   * Record affirmative consent, then create the run, its two steps and the audit trail in
   * the same transaction.
   *
   * Before anything is recorded the feature flag, the current policy release, the directory
   * release and entry, the resolved destination, the case session verification and the
   * case's ownership and status are all re-checked against the approved terms. A decline, a
   * stale digest, an expired proposal, an out-of-scope grant or a closed or handed-off case
   * grants nothing.
   */
  async consent(input: ConsentOutreachInput): Promise<ConsentOutreachResult> {
    const now = input.consentedAt ?? this.deps.clock.now();
    const deps = this.deps;

    try {
      const authority = await deps.authority.current({
        companyId: input.companyId,
        caseId: input.caseId,
        actorId: input.actorId,
        sessionBinding: input.sessionBinding,
        verificationId: input.verificationId,
        now,
      });
      if (authority.kind !== 'verified') throw new CoordinatorRefusal(authority.reason);

      const proposal = await deps.store.transaction(input.companyId, (scope) =>
        scope.coordination.consents.findByProposal(input.companyId, input.proposalId),
      );
      if (proposal === null) throw new CoordinatorRefusal('the proposal does not exist');
      if (proposal.caseId !== input.caseId) throw new CoordinatorRefusal('the proposal belongs to another case');
      if (proposal.consentDigest !== input.consentDigest) throw new CoordinatorRefusal('the approved terms changed');

      const policy = await deps.policy.current({ companyId: input.companyId, purpose: OUTREACH_PURPOSE });
      if (!policy.enabled) throw new CoordinatorRefusal('the outreach feature flag is off');
      if (policy.outcome !== 'allow') throw new CoordinatorRefusal(policy.reason);
      if (policy.policyVersion !== proposal.terms.policyVersion) {
        throw new CoordinatorRefusal('the outreach policy changed after the proposal');
      }

      const directoryRef = await deps.directory.current({
        companyId: input.companyId,
        directoryId: proposal.terms.directoryId,
      });
      if (directoryRef === null || directoryRef.version !== proposal.terms.directoryVersion) {
        throw new CoordinatorRefusal('the approved directory release is no longer in force');
      }
      const entry = await deps.directory.resolve({
        companyId: input.companyId,
        directoryId: proposal.terms.directoryId,
        directoryVersion: proposal.terms.directoryVersion,
        merchantRef: proposal.terms.merchantRef,
      });
      if (
        entry === null ||
        entry.destinationRef !== proposal.terms.destinationRef ||
        entry.merchantPrincipalRef !== proposal.terms.merchantPrincipalRef ||
        entry.verification !== 'sandbox_verified'
      ) {
        throw new CoordinatorRefusal('the merchant no longer matches the approved terms');
      }
      const destination = await deps.directory.destination({
        companyId: input.companyId,
        directoryId: proposal.terms.directoryId,
        destinationRef: proposal.terms.destinationRef,
      });
      if (destination === null || outreachDestinationDigest(destination) !== proposal.terms.destinationDigest) {
        throw new CoordinatorRefusal('the approved destination changed after the proposal');
      }
      if (Date.parse(proposal.terms.expiresAt) <= Date.parse(now)) {
        throw new CoordinatorRefusal('the proposal expired');
      }

      return await deps.store.transaction(input.companyId, async (scope) => {
        const state = await lockCase(scope, input.companyId, input.caseId);
        if (state === null) throw new CoordinatorRefusal('the case does not exist in this company');
        const refusal = isOpenCase(state, now);
        if (refusal !== null) throw new CoordinatorRefusal(refusal);

        const outcome = await scope.coordination.consents.recordConsent({
          companyId: input.companyId,
          proposalId: input.proposalId,
          consentDigest: input.consentDigest,
          actorId: input.actorId,
          sessionBinding: input.sessionBinding,
          verificationId: input.verificationId,
          consentedAt: now,
        });
        if (outcome.kind === 'not_found') throw new CoordinatorRefusal('the proposal does not exist');
        if (outcome.kind === 'digest_mismatch') throw new CoordinatorRefusal('the approved terms changed');
        if (outcome.kind === 'not_open') throw new CoordinatorRefusal(`the proposal is ${outcome.status}`);

        const consent = outcome.consent;
        if (consent.caseId !== input.caseId) throw new CoordinatorRefusal('the proposal belongs to another case');
        if (
          consent.grantedBy?.actorId !== input.actorId ||
          consent.sessionBinding !== input.sessionBinding ||
          consent.verificationId !== input.verificationId
        ) {
          throw new CoordinatorRefusal('the grant is bound to a different principal or session');
        }

        const existingRun = await scope.coordination.runs.findByRequest(
          input.companyId,
          input.caseId,
          consent.requestId,
        );
        if (existingRun !== null) {
          if (existingRun.requestDigest !== consent.consentDigest) {
            throw new CoordinatorRefusal('the request id is already used for different terms');
          }
          return {
            kind: 'consented' as const,
            runId: existingRun.runId,
            tasks: await scope.coordination.tasks.listForRun(input.companyId, existingRun.runId),
            expiresAt: consent.terms.expiresAt,
            alreadyConsented: true,
          };
        }

        // A new run must not start beside a message the case never accounted for: the effect
        // may still be in flight, and a fresh disclosure would race it.
        const outstanding = await scope.coordination.deliveries.listOutstandingForCase(
          input.companyId,
          input.caseId,
        );
        if (outstanding.length > 0) {
          throw new CoordinatorRefusal(
            'an earlier message for this case may have been sent and must be reconciled before a new inquiry starts',
          );
        }

        const runId = deps.ids.uuid();
        const run: CoordinationRun = {
          contractVersion: '1.0',
          runId,
          companyId: input.companyId,
          caseId: input.caseId,
          requestId: consent.requestId,
          requestDigest: consent.consentDigest,
          templateId: OUTREACH_PLAN_TEMPLATE.templateId,
          templateVersion: OUTREACH_PLAN_TEMPLATE.version,
          status: 'running',
          revision: 1,
          deadline: consent.terms.expiresAt,
          createdAt: now,
          updatedAt: now,
          grantId: consent.grantId,
        };
        const tasks = instantiateOutreachTasks({
          companyId: input.companyId,
          runId,
          now,
          ids: deps.ids,
        });
        const stored = await scope.coordination.runs.insert({ companyId: input.companyId, run, tasks });

        await appendCoordinationAudit(deps, scope, {
          companyId: input.companyId,
          caseId: input.caseId,
          runId: stored.runId,
          occurredAt: now,
          kind: 'consent_granted',
          actorId: input.actorId,
          actorKind: 'customer',
          consentDigest: consent.consentDigest,
          reason: 'the customer approved the exact question and recipient',
          detail: { proposalId: input.proposalId, grantId: consent.grantId, sessionBinding: input.sessionBinding },
        });
        await appendCoordinationAudit(deps, scope, {
          companyId: input.companyId,
          caseId: input.caseId,
          runId: stored.runId,
          occurredAt: now,
          kind: 'run_created',
          actorId: input.actorId,
          actorKind: 'customer',
          consentDigest: consent.consentDigest,
          reason: 'run and both steps committed with the grant',
          detail: {
            templateId: run.templateId,
            templateVersion: run.templateVersion,
            stepCount: String(tasks.length),
            steps: tasks.map((task) => task.stepKey).join(','),
          },
        });

        return {
          kind: 'consented' as const,
          runId: stored.runId,
          tasks: await scope.coordination.tasks.listForRun(input.companyId, stored.runId),
          expiresAt: consent.terms.expiresAt,
          alreadyConsented: outcome.kind === 'already_consented',
        };
      });
    } catch (error) {
      if (error instanceof CoordinatorRefusal) return { kind: 'refused', reason: error.reason };
      throw error;
    }
  }

  /**
   * Decline an open proposal, or revoke a granted consent and stop its run.
   *
   * One transaction under the case row's lock, and every decision is made before the first
   * write: the consent must belong to the case the caller names, a customer may only act on
   * their own grant and from the session that gave it, and a decline names a case whose
   * verification is still current. A proposal that was never granted is *declined* — it has
   * no grant to revoke — so closing it before consent leaves a declined row and a
   * `consent_declined` audit, never a revocation that silently did nothing.
   *
   * The run the grant created is read in the same critical section and moved with the exact
   * status and revision read here; a run that has already published its result is left
   * alone. A dispatched message is not recalled: the intent stays where the sweep can find
   * it, and only future work stops.
   */
  async cancel(input: CancelOutreachInput): Promise<CancelOutreachResult> {
    const now = input.cancelledAt ?? this.deps.clock.now();
    const deps = this.deps;
    const actorKind = input.actorKind ?? 'customer';
    const declined = input.decline === true;

    try {
      return await deps.store.transaction(input.companyId, async (scope) => {
        const caseState = await lockCase(scope, input.companyId, input.caseId);
        if (caseState === null) return { kind: 'not_found' as const };

        const consent =
          input.proposalId === undefined
            ? await scope.coordination.consents.findForCase(input.companyId, input.caseId)
            : await scope.coordination.consents.findByProposal(input.companyId, input.proposalId);
        if (consent === null || consent.caseId !== input.caseId) return { kind: 'not_found' as const };

        if (actorKind === 'customer') {
          if (input.actorId === undefined) {
            throw new CoordinatorRefusal('a customer decision needs the authenticated customer');
          }
          if (consent.grantedBy !== undefined) {
            // An active grant authorises nothing unless the exact actor and the session that
            // gave it ask for the change.
            if (consent.grantedBy.actorId !== input.actorId) {
              throw new CoordinatorRefusal('the grant belongs to another customer');
            }
            if (input.sessionBinding === undefined || consent.sessionBinding !== input.sessionBinding) {
              throw new CoordinatorRefusal('the grant was given in another session');
            }
          } else if (!declined) {
            throw new CoordinatorRefusal('the proposal has no grant to revoke');
          }
          if (declined) {
            // A proposal carries no grant binding, so the decision is authorised by the case
            // as it stands now: an open case whose verification is still current.
            const lapsed = notCurrentCase(caseState, now);
            if (lapsed !== null) throw new CoordinatorRefusal(lapsed);
          }
        }

        const run = await scope.coordination.runs.findByGrant(input.companyId, consent.grantId);

        // The run that grant created, as read under this lock. Anything that has published a
        // result, or already stopped, is accounted for before the consent row is touched.
        const openRun =
          run !== null && (run.status === 'running' || run.status === 'waiting' || run.status === 'needs_review')
            ? run
            : null;
        if (openRun !== null) {
          if (openRun.publicationId !== undefined) {
            throw new CoordinatorRefusal('the inquiry already published its result');
          }
          const publication = await scope.coordination.publications.findForRun(input.companyId, openRun.runId);
          if (publication !== null) throw new CoordinatorRefusal('the inquiry already published its result');
        }

        if (consent.status === 'active') {
          const revoked = await scope.coordination.consents.revoke({
            companyId: input.companyId,
            proposalId: consent.proposalId,
            revokedAt: now,
            reason: input.reason,
          });
          if (revoked.kind !== 'recorded') {
            throw new CoordinatorRefusal(
              `the grant is ${revoked.kind === 'not_open' ? revoked.status : revoked.kind}, so nothing was revoked`,
            );
          }
          const stopped = await this.stopRunInScope(scope, input, openRun, now);
          await appendCoordinationAudit(deps, scope, {
            companyId: input.companyId,
            caseId: input.caseId,
            ...(run === null ? {} : { runId: run.runId }),
            occurredAt: now,
            kind: 'consent_revoked',
            ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
            actorKind,
            consentDigest: consent.consentDigest,
            reason: input.reason,
            detail: {
              proposalId: consent.proposalId,
              grantId: consent.grantId,
              run: stopped,
              effect: 'a dispatched message stands; no further message is sent',
            },
          });
          return {
            kind: 'cancelled' as const,
            revoked: true,
            ...(run === null ? {} : { runId: run.runId }),
          };
        }

        if (consent.status === 'proposed') {
          // Closing a proposal before consent is a decline: no grant existed, so there is
          // nothing to revoke, and the row can never become a grant afterwards.
          const closed = await scope.coordination.consents.decline({
            companyId: input.companyId,
            proposalId: consent.proposalId,
            declinedAt: now,
            reason: input.reason,
          });
          if (closed.kind !== 'recorded') {
            throw new CoordinatorRefusal(
              `the proposal is ${closed.kind === 'not_open' ? closed.status : closed.kind}, so nothing was closed`,
            );
          }
          await appendCoordinationAudit(deps, scope, {
            companyId: input.companyId,
            caseId: input.caseId,
            occurredAt: now,
            kind: 'consent_declined',
            ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
            actorKind,
            consentDigest: consent.consentDigest,
            reason: input.reason,
            detail: { proposalId: consent.proposalId, closingState: 'declined' },
          });
          return declined
            ? { kind: 'declined' as const, proposalId: consent.proposalId }
            : { kind: 'cancelled' as const, revoked: false };
        }

        // Already closed: a repeated decision changes nothing and stops a run left behind.
        if (declined && consent.status === 'declined') {
          return { kind: 'declined' as const, proposalId: consent.proposalId };
        }
        const stopped = await this.stopRunInScope(scope, input, openRun, now);
        if (stopped === 'cancelled') {
          await appendCoordinationAudit(deps, scope, {
            companyId: input.companyId,
            caseId: input.caseId,
            ...(run === null ? {} : { runId: run.runId }),
            occurredAt: now,
            kind: 'consent_revoked',
            ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
            actorKind,
            consentDigest: consent.consentDigest,
            reason: input.reason,
            detail: { proposalId: consent.proposalId, run: stopped },
          });
        }
        return {
          kind: 'cancelled' as const,
          revoked: false,
          ...(run === null ? {} : { runId: run.runId }),
        };
      });
    } catch (error) {
      if (error instanceof CoordinatorRefusal) return { kind: 'refused', reason: error.reason };
      throw error;
    }
  }

  /** What the customer sees after reconnecting: a state, a reason and no invented success. */
  async status(input: OutreachStatusInput): Promise<CoordinationCaseProjection> {
    return this.deps.store.transaction(input.companyId, async (scope) => {
      const consent = await scope.coordination.consents.findForCase(input.companyId, input.caseId);
      const latestRun = await scope.coordination.runs.findLatestForCase(input.companyId, input.caseId);
      // The run this consent produced. A proposal that replaced a closed inquiry is projected
      // on its own, never through the earlier run the case still holds.
      const run =
        latestRun === null || consent === null || latestRun.grantId === consent.grantId
          ? latestRun
          : await scope.coordination.runs.findByGrant(input.companyId, consent.grantId);
      const publication =
        run === null ? null : await scope.coordination.publications.findForRun(input.companyId, run.runId);
      const delivery =
        run === null ? null : await scope.coordination.deliveries.findForRun(input.companyId, run.runId);
      const evidence = run === null ? [] : await scope.coordination.evidence.listForRun(input.companyId, run.runId);

      // The case's outstanding effect, read across every run it recorded. A send that may have
      // left belongs to the case, not to whichever run is latest: a cancelled or superseded
      // inquiry keeps it, and a published result does not release it. A prepared intent that
      // cannot have left and an acknowledged or proved-absent send are not effects.
      const outstanding = await scope.coordination.deliveries.listOutstandingForCase(
        input.companyId,
        input.caseId,
      );
      const pendingEffect = outstanding.length > 0;

      // A durable record that the merchant's answer arrived and nothing has turned it into a
      // result yet. It is read from the inbox event, which retention keeps, so it survives the
      // purge of the evidence behind it; a published answer is the result, so it is not this.
      const receivedButUnprocessed =
        delivery !== null &&
        (publication === null || publication.answer === undefined) &&
        (await scope.coordination.evidence.hasAttachedEvent(input.companyId, delivery.intentId));

      const consentFields =
        consent === null
          ? {}
          : {
              proposalId: consent.proposalId,
              consentExpiresAt: consent.terms.expiresAt,
              question: consent.terms.question,
              merchantDisplayName: consent.terms.merchantDisplayName,
            };
      const disposition = receivedButUnprocessed ? { receivedButUnprocessed: true } : {};

      if (consent === null && run === null) {
        return { caseState: 'pending', reason: 'no inquiry was requested', pendingEffect: false };
      }

      if (publication !== null) {
        const state =
          publication.outcome === 'answered'
            ? 'answered'
            : publication.outcome === 'cancelled'
              ? 'cancelled'
              : 'needs_review';
        return {
          caseState: state,
          reason: publication.reason ?? `the inquiry finished as ${publication.outcome}`,
          ...consentFields,
          ...(run === null ? {} : { runId: run.runId }),
          ...(publication.answer === undefined ? {} : { answer: publication.answer }),
          ...(publication.answeredAt === undefined ? {} : { answeredAt: publication.answeredAt }),
          ...(publication.attribution === undefined ? {} : { attribution: publication.attribution }),
          ...(publication.evidenceId === undefined ? {} : { evidenceId: publication.evidenceId }),
          publicationId: publication.publicationId,
          pendingEffect,
          ...disposition,
        };
      }

      if (run !== null && run.status === 'cancelled') {
        return {
          caseState: 'cancelled',
          reason: 'the inquiry was cancelled',
          ...consentFields,
          runId: run.runId,
          pendingEffect,
          ...disposition,
        };
      }
      if (run !== null && run.status === 'needs_review') {
        return {
          caseState: 'needs_review',
          reason: 'an operator needs to review the outcome',
          ...consentFields,
          runId: run.runId,
          pendingEffect,
          ...disposition,
        };
      }
      if (consent !== null && consent.status === 'proposed') {
        return {
          caseState: 'pending',
          reason: 'waiting for your consent',
          ...consentFields,
          pendingEffect: false,
        };
      }
      // A proposal that closed before any grant was made is a decision, not work in
      // progress: the customer declined it, or its approval lapsed. Nothing was sent by that
      // proposal, but the case may still hold an earlier send nobody has accounted for, so the
      // pending effect is reported rather than assumed away.
      if (consent !== null && (consent.status === 'declined' || consent.status === 'expired')) {
        return {
          caseState: 'cancelled',
          reason:
            consent.status === 'declined'
              ? 'you declined to contact the merchant, so nothing was sent'
              : 'the approval expired before it was decided, so nothing was sent',
          ...consentFields,
          ...(run === null ? {} : { runId: run.runId }),
          pendingEffect,
          ...disposition,
        };
      }
      if (delivery !== null && delivery.acknowledgedAt !== undefined) {
        const accepted = evidence.find((row) => row.state === 'accepted');
        return {
          caseState: 'waiting_on_merchant',
          reason:
            accepted === undefined ? 'the merchant was contacted; no answer yet' : 'the merchant answered; the update is being prepared',
          ...consentFields,
          ...(run === null ? {} : { runId: run.runId }),
          pendingEffect,
          ...disposition,
        };
      }
      return {
        caseState: 'pending',
        reason: 'the inquiry is being prepared',
        ...consentFields,
        ...(run === null ? {} : { runId: run.runId }),
        pendingEffect,
        ...disposition,
      };
    });
  }

  /** One pass of due work: claim, gate, send, record. Safe to run concurrently. */
  async runDueWork(companyId: string): Promise<number> {
    return runAllDueWork(this.deps, companyId, this.deps.clock.now());
  }

  /** One maintenance pass: expiry, retention, reconciliation, overdue runs, due work. */
  async maintenance(companyId: string): Promise<MaintenanceReport> {
    return runMaintenance(this.deps, companyId);
  }

  /**
   * Reconcile the outstanding sends of one case, and nothing else.
   *
   * The scoped counterpart of the sweep's reconciliation step: it looks up every effect this
   * case never accounted for by its original key and records the receipts the provider
   * proves. It does not expire consent, purge evidence, dispatch due work or touch another
   * case, and it never re-enables a consent a cancellation closed. The report counts the
   * effects this call settled for this case, so the caller can pass through what actually
   * happened rather than an aggregate over the tenant.
   */
  async reconcileCase(companyId: string, caseId: string): Promise<CaseReconcileReport> {
    return reconcileCaseEffects(this.deps, companyId, caseId);
  }

  /**
   * The narrow trusted callback the caller hands over after verifying raw bytes.
   *
   * `content` is the authenticated body as it arrived, together with the measured size of the
   * signed envelope it arrived in. Both are passed only to the intake's content decision, which
   * runs under the case row lock once the reply has been correlated to its account, thread,
   * principal, case and window, and before any evidence or review row exists. They are dropped
   * with the call: never stored, never logged and never returned. An unavailable guard throws,
   * so the caller's transaction rolls back and the provider's redelivery stays retryable.
   */
  async ingestReply(
    callback: TrustedOutreachCallback,
    content?: { readonly text: string; readonly envelopeBytes: number },
  ): Promise<ReplyIntakeResult> {
    return ingestTrustedReply(this.deps, callback, content);
  }

  /** Operator release: cancel, or resume once every gate holds. */
  async release(input: OperatorReleaseInput): Promise<OperatorReleaseResult> {
    return releaseByOperator(this.deps, input);
  }

  /**
   * Whether an operator may resume this case's held inquiry, as one line, or nothing at all.
   *
   * The read-only preview of `release({ resume: true })`: it takes the same decision from the
   * same facts and writes nothing, so a console can offer the control from the coordinator's own
   * answer instead of restating the gate.
   */
  async resumeBlocker(input: { readonly companyId: string; readonly caseId: string }): Promise<string | null> {
    return resumeBlocker(this.deps, input);
  }

  /** The step keys the fixed template declares, for callers that render progress. */
  get stepKeys(): Readonly<typeof OUTREACH_STEP_KEYS> {
    return OUTREACH_STEP_KEYS;
  }

  /**
   * Stop the run a grant created, inside the caller's transaction and under the case lock.
   *
   * The transition carries the exact status and revision read in this critical section, so a
   * run that moved is refused rather than forced, and a run that is not live is left alone.
   * The send intent is deliberately not touched: an effect that may already have happened
   * stays where the sweep can reconcile it.
   */
  private async stopRunInScope(
    scope: CoordinationScope,
    input: CancelOutreachInput,
    openRun: CoordinationRun | null,
    now: string,
  ): Promise<'cancelled' | 'none'> {
    if (openRun === null) return 'none';
    const outcome = await scope.coordination.runs.transition({
      companyId: input.companyId,
      runId: openRun.runId,
      expectedStatus: [openRun.status],
      expectedRevision: openRun.revision,
      status: 'cancelled',
      updatedAt: now,
    });
    if (outcome.kind !== 'updated') {
      throw new CoordinatorRefusal('the inquiry changed while the cancellation was decided, so nothing was cancelled');
    }
    return 'cancelled';
  }

  /**
   * Why the proposal an initiating request already produced is closed.
   *
   * The reason is fixed text: it names the state the customer decided or let lapse, and it
   * never restates the request as if it were still open.
   */
  private closedReason(consent: OutreachConsent): string {
    if (consent.status === 'declined') return 'this request was declined, so nothing was sent';
    if (consent.status === 'revoked') return 'the consent for this request was revoked';
    return 'this request expired before it was decided, so nothing was sent';
  }

  /** True while a consent row is the case's open decision: undecided or granted, and unexpired. */
  private isLiveConsent(consent: OutreachConsent, now: string): boolean {
    if (consent.status !== 'proposed' && consent.status !== 'active') return false;
    return Date.parse(consent.terms.expiresAt) > Date.parse(now);
  }

  private terms(input: {
    directoryId: string;
    directoryVersion: string;
    entry: { merchantRef: string; displayName: string; destinationRef: string; merchantPrincipalRef: string };
    destinationDigest: string;
    policyVersion: string;
    expiresAt: string;
  }): OutreachConsentTerms {
    return outreachConsentTermsSchema.parse({
      templateId: OUTREACH_PLAN_TEMPLATE.templateId,
      templateVersion: OUTREACH_PLAN_TEMPLATE.version,
      questionId: OUTREACH_QUESTION.questionId,
      questionVersion: OUTREACH_QUESTION.version,
      question: OUTREACH_QUESTION.text,
      subject: OUTREACH_MESSAGE_SUBJECT,
      channel: 'email',
      purpose: OUTREACH_PURPOSE,
      directoryId: input.directoryId,
      directoryVersion: input.directoryVersion,
      merchantRef: input.entry.merchantRef,
      merchantDisplayName: input.entry.displayName,
      merchantPrincipalRef: input.entry.merchantPrincipalRef,
      destinationRef: input.entry.destinationRef,
      destinationDigest: input.destinationDigest,
      permittedFields: [...OUTREACH_PERMITTED_FIELDS],
      policyVersion: input.policyVersion,
      expiresAt: input.expiresAt,
    });
  }
}
