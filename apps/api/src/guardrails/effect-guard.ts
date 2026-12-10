import {
  buildGuardDecision,
  checkQuoteBinding,
  checkStoredQuoteBinding,
  quoteBindingConditions,
  resolveGuardSettings,
} from '@teekirol/guardrails';
import type { GuardReasonCode } from '@teekirol/shared-types';
import type {
  EffectGuardInput,
  EffectGuardPort,
  EffectGuardScope,
  EffectGuardVerdict,
  EffectQuoteFreshness,
} from '@teekirol/workflow-engine';
import type { GuardQuoteBinding } from '@teekirol/shared-types';

/**
 * The booking effect gate used at dispatch and lease reclaim.
 *
 * It runs inside the claim transaction. The authoritative quote binding recorded with the
 * admitted evaluation is re-checked against the exact proposal, the current code/tenant
 * ceiling and the clock, and the resulting decision is appended through the same scope. A
 * blocked or conflicting decision therefore leaves no claim behind.
 *
 * The second half of the check is the provider's own answer. The execution service reads the
 * booking, its availability and a fresh quote immediately before the claim — outside this
 * transaction, so no provider call is made while it is held — and passes the result in. A
 * changed current slot, a changed fee or currency, or a changed booking or availability
 * revision stops the claim and requires a new confirmation. Because the stop happens before
 * the claim, no provider request exists: the verdict is `re_evaluate` with its own code, so the
 * channel can say truthfully that nothing was sent and offer the current terms. A fresh quote
 * id alone is not a change: the terms and revisions are what the customer was shown, so the id
 * that is valid now travels to the provider as the write condition instead.
 *
 * With no reader at all the claim is blocked for a booking change that has a binding. The
 * absence of a check is not evidence that the quote is still good.
 *
 * The immutable ceiling is also enforced by the execution service itself, before this port is
 * consulted, so a build that injects no guard at all still cannot write above it.
 */

export interface BookingEffectGuardOptions {
  readonly clock: { now(): string };
  /** The tenant's business fee limit. The code ceiling always remains the maximum. */
  readonly tenantLimitMinor: number;
}

const BLOCK_DETAILS: Readonly<Record<GuardReasonCode, string>> = {
  allowed: 'allowed',
  guard_scope_missing: 'the platform scope is missing',
  guard_settings_unavailable: 'the settings revision is unavailable',
  guard_decision_unavailable: 'the decision ledger is unavailable',
  guard_key_missing: 'the content binding key is missing',
  replay_conflict: 'the request was reused with different content',
  turn_pending: 'another message of the conversation is still unfinished',
  body_too_large: 'the body exceeds the ceiling',
  subject_too_large: 'the subject exceeds the ceiling',
  sms_segments_exceeded: 'the message exceeds the segment ceiling',
  callback_envelope_too_large: 'the callback envelope exceeds the ceiling',
  malformed_unicode: 'the text is not well-formed Unicode',
  unsupported_encoding: 'the encoding is not supported',
  invalid_request_shape: 'the submission shape is not supported',
  empty_text: 'the submission carried no text',
  detector_saturated: 'the detector could not cover the whole candidate',
  attachment_unsupported: 'attachments are not supported',
  payment_credential: 'a payment credential is present',
  verification_secret: 'a verification secret is present',
  pii_email: 'an email address is present',
  pii_phone: 'a phone number is present',
  pii_postal_address: 'a postal address is present',
  pii_person_name: 'a person name is present',
  content_only_placeholders: 'only placeholders would remain',
  protected_term_masked: 'redaction would cover a protected term',
  redaction_changed_meaning: 'redaction would change the meaning',
  quote_missing: 'the authoritative quote is missing',
  quote_not_authoritative: 'the quote is not the authoritative one bound to the proposal',
  quote_unavailable: 'the quoted change is not available',
  quote_expired: 'the quote has expired',
  quote_fee_mismatch: 'the quoted fee does not match the proposal',
  quote_slot_mismatch: 'the quoted slot does not match the proposal',
  quote_booking_mismatch: 'the quote belongs to another booking',
  currency_not_supported: 'the currency is not supported',
  fee_not_integer: 'the fee is not an integer amount',
  fee_negative: 'the fee is negative',
  fee_above_ceiling: 'the fee exceeds the booking ceiling',
  action_not_supported: 'the action is not supported by this guard',
  challenge_expired: 'the challenge has expired',
  challenge_attempts_exhausted: 'the challenge has no attempts left',
  challenge_not_pending: 'the challenge is not pending',
  challenge_ceiling_invalid: 'the challenge record is invalid',
  challenge_reserved: 'a challenge slot is reserved',
  challenge_mismatched: 'the challenge answer did not match',
  challenge_unknown: 'the challenge answer was not decided',
  consent_missing: 'consent is missing',
  messaging_window_closed: 'the messaging window is closed',
  verification_required: 'verification is required',
  authority_missing: 'authority is missing',
  routing_material_missing: 'the restricted routing record is missing',
  template_unapproved: 'the template is not approved',
  legacy_unchecked: 'the legacy value has not been checked',
  fallback_refused: 'the fallback was refused',
  dispatch_policy_denied: 'the business policy did not allow the change',
  dispatch_approval_missing: 'the change is waiting for an approval that is not in force',
  dispatch_scope_mismatch: 'the record does not belong to this company, case and proposal',
  dispatch_ownership_handoff: 'an operator owns the case, so automated writes are paused',
  dispatch_verification_expired: 'the scoped verification does not authorise this write',
  dispatch_confirmation_stale: 'the confirmation does not match the current parameters',
  dispatch_terminal_operation: 'the operation is already terminal',
  dispatch_reconciliation_required: 'the previous outcome is unknown and must be reconciled first',
  dispatch_policy_superseded: 'the recorded decision used a policy that is no longer in force',
  dispatch_policy_unavailable: 'no policy is in force for this action',
  dispatch_connector_weakened: 'the connector now offers weaker guarantees than the operation recorded',
};

/**
 * The provider's half of the claim check.
 *
 * A booking change may only be written against the quote the customer confirmed: same terms,
 * same current slot, same booking and availability revisions. A fresh quote id for unchanged
 * terms is accepted, because providers re-issue ids within a validity window; the id used at
 * the write is the fresh one.
 *
 * `null` is the comparison's own answer that the confirmed terms still hold. It is not
 * interchangeable with a reason: the caller blocks on a reason and allows on `null`.
 */
function freshnessReason(input: {
  readonly freshness: EffectQuoteFreshness;
  readonly binding: GuardQuoteBinding | null;
  readonly proposal: EffectGuardInput['proposal'];
  readonly now: string;
  readonly tenantLimitMinor?: number;
}): GuardReasonCode | null {
  switch (input.freshness.kind) {
    case 'not_read':
      return 'quote_unavailable';
    case 'unavailable':
      return 'quote_unavailable';
    case 'changed':
      return 'quote_not_authoritative';
    case 'current':
      return checkQuoteBinding({
        binding: input.binding,
        proposal: input.proposal,
        quote: input.freshness.quote,
        now: input.now,
        tenantLimitMinor: input.tenantLimitMinor,
      });
  }
}

/** Reasons that describe the quote the customer confirmed having moved. */
const QUOTE_CHANGE_REASONS: ReadonlySet<GuardReasonCode> = new Set<GuardReasonCode>([
  'quote_not_authoritative',
  'quote_unavailable',
  'quote_expired',
  'quote_fee_mismatch',
  'quote_slot_mismatch',
  'quote_booking_mismatch',
]);

/**
 * How a stopped claim is reported when the reason came from the fresh read.
 *
 * Nothing has been sent at this point — the guard runs before the claim inside the claim
 * transaction — so the same facts that make the write unsafe also make a fresh authorization
 * safe. The verdict says so with its own typed code, and the decision ledger keeps the exact
 * rule that stopped it. A reason that came from the stored binding or the settings read is not
 * a quote change and stays a block.
 */
function reEvaluationCode(
  freshness: EffectQuoteFreshness,
  reason: GuardReasonCode,
): 'quote_changed_before_claim' | 'quote_unreadable_before_claim' | null {
  switch (freshness.kind) {
    case 'changed':
      return 'quote_changed_before_claim';
    case 'unavailable':
    case 'not_read':
      return 'quote_unreadable_before_claim';
    case 'current':
      return QUOTE_CHANGE_REASONS.has(reason) ? 'quote_changed_before_claim' : null;
  }
}

export function createBookingEffectGuard(options: BookingEffectGuardOptions): EffectGuardPort {
  return {
    async authorize(input: EffectGuardInput, scope: EffectGuardScope): Promise<EffectGuardVerdict> {
      const now = options.clock.now();
      let settingsRevision = 0;
      let settingsFault: GuardReasonCode | null = null;
      try {
        const active = await scope.readGuardSettings(input.companyId);
        // A stored revision must parse; a malformed one blocks rather than selecting 0.
        settingsRevision = active === null ? 0 : resolveGuardSettings(active).revision;
      } catch {
        settingsFault = 'guard_settings_unavailable';
      }

      const binding = await scope.readQuoteBinding(input.companyId, input.proposal.proposalId);
      const storedReason = checkStoredQuoteBinding({
        binding,
        proposal: input.proposal,
        now,
        tenantLimitMinor: options.tenantLimitMinor,
      });
      const freshness = input.freshness ?? { kind: 'not_read' as const };
      const freshReason =
        storedReason !== null
          ? null
          : freshnessReason({
              freshness,
              binding,
              proposal: input.proposal,
              now,
              tenantLimitMinor: options.tenantLimitMinor,
            });
      const reason = settingsFault ?? storedReason ?? freshReason;
      // A reason that the fresh read produced is a quote that moved, not a broken contract:
      // no provider request exists yet, so the claim stops and the customer is offered the
      // current terms instead. Every other reason stays a block.
      const reEvaluation =
        reason === null || settingsFault !== null || storedReason !== null
          ? null
          : reEvaluationCode(freshness, reason);

      const latest = await scope.latestGuardDecision(input.companyId, input.operationId, 'effect_claim');
      const decision = buildGuardDecision({
        companyId: input.companyId,
        logicalRequestId: input.operationId,
        evaluationSequence: (latest?.evaluationSequence ?? 0) + 1,
        stage: 'effect_claim',
        action: input.proposal.action,
        actor: { kind: 'automation' },
        caseId: input.caseId,
        proposalId: input.proposal.proposalId,
        operationId: input.operationId,
        ...(input.businessDecisionId === undefined ? {} : { businessDecisionId: input.businessDecisionId }),
        settingsRevision,
        outcome: reason === null ? 'allow' : 'block',
        winningRule: reason ?? 'allowed',
        reasonCodes: reason === null ? ['allowed'] : [reason],
        checkedRules: [
          'quote_missing',
          'quote_not_authoritative',
          'quote_unavailable',
          'quote_expired',
          'quote_slot_mismatch',
          'quote_booking_mismatch',
          'quote_fee_mismatch',
          'quote_slot_mismatch',
          'quote_booking_mismatch',
          'currency_not_supported',
          'fee_not_integer',
          'fee_negative',
          'fee_above_ceiling',
          'allowed',
        ],
        occurredAt: now,
      });

      if (reason !== null) {
        // A refusal is a decision the platform has already taken, so its evidence is recorded
        // before the claim is attempted and commit with the transaction that stops the
        // dispatch. A ledger that cannot take the row throws, so nothing is claimed.
        const appended = await scope.appendGuardDecision(decision);
        if (appended === 'conflict') {
          return {
            kind: 'block',
            code: 'replay_conflict',
            detail: BLOCK_DETAILS.replay_conflict,
          };
        }
        if (reEvaluation !== null) {
          return {
            kind: 're_evaluate',
            code: reEvaluation,
            detail: BLOCK_DETAILS[reason],
            decisionId: decision.decisionId,
          };
        }
        return {
          kind: 'block',
          code: reason,
          detail: BLOCK_DETAILS[reason],
          decisionId: decision.decisionId,
        };
      }
      if (freshness.kind !== 'current' || binding === null) {
        // Unreachable: a `current` read is the only path that clears `freshReason`.
        return {
          kind: 'block',
          code: 'quote_unavailable',
          detail: BLOCK_DETAILS.quote_unavailable,
          decisionId: decision.decisionId,
        };
      }
      // The allow is the evidence of a *claim*, not of an evaluation. Recording it here would
      // leave an admitted effect behind when the conditional claim is then refused — because
      // another writer already owns the attempt, or because a fact the guard could not see
      // moved. The execution service appends this staged decision only after the claim was won,
      // in the same transaction, so a ledger fault rolls the winning claim back with it.
      return {
        kind: 'allow',
        decisionId: decision.decisionId,
        conditions: quoteBindingConditions(freshness.quote),
        pendingDecision: decision,
      };
    },
  };
}
