/**
 * The fixture-only Conversations proof-check connector.
 *
 * The approved specification reserves one counted slot before a supplied code is checked, and keeps
 * each submission's own verdict: a verdict is committed against the correlation of that reservation
 * before any read-only reconciliation may see it, and it is never re-decided. The platform's
 * `VerificationProvider.checkChallenge` cannot carry that — its correlation is case-level, it has no
 * durable invocation record and it has no typed result to read back — so this port is separate and
 * fixture-only. It has exactly two operations: `check` and a read-only `lookupResult`.
 *
 * `check` takes the exact tenant, verification and issue identity of the precommitted slot, the
 * protected handle the caller committed for it, the opaque server-generated correlation of the
 * reservation and the one supplied answer. It counts its entry in the provider's own ledger
 * *before* deduplicating or evaluating anything, so an entry is evidence whether the check is
 * refused, duplicated or realized. Then:
 *
 *  - a verdict that already stands for this exact scope and correlation is answered as it is; a
 *    duplicate observation realizes no second check and cannot change what was decided (the plan's
 *    "distinguish check invocations from result lookups", and its "a duplicate observation cannot
 *    realize a second check, but actual entries remain independently counted");
 *  - the slot has to be a real acceptance of the provider's issuance ledger, read-only, for exactly
 *    this scope. Two independent, potentially slow reads happen before anything is decided — the
 *    entry commits, then the issue is looked up — so the deadline is judged at the instant sampled
 *    *after* both answered, and it is the earlier of the accepted issue's deadline and the deadline
 *    the reservation was precommitted under;
 *  - the expected handle has to be the stable handle the provider derives for that acceptance from
 *    the same synthetic fixture key material the issuance port uses, so a slot is only ever checked
 *    against the issue it was precommitted for;
 *  - only then is the trusted local fixture answer compared, with the pilot's existing constant-time
 *    rule, and one typed `matched`/`mismatched` verdict is persisted for the exact scope and
 *    correlation before this call answers.
 *
 * `lookupResult` takes no answer at all: it reads the typed verdict that stands for an exact scope and
 * correlation, and it never checks anything.
 *
 * Nothing here stores, logs or returns the answer or its hash, the handle, a raw subject, a contact, a
 * credential or a request. The ledger row is the opaque scope, the correlation, the verdict and the
 * instant it was realized.
 */
import { randomUUID } from 'node:crypto';

import type { GuardFingerprintKey } from '@teekirol/guardrails';

import { constantTimeEquals, LOCAL_VERIFICATION_CONNECTOR_ID } from '../concierge/verification.js';
import { issuanceHandle } from './fixture-issuance.js';
import type { FixtureAcceptanceRecord, FixtureAcceptanceScope } from './fixture-issuance-ledger.js';
import type {
  FixtureProofLedger,
  FixtureProofOutcome,
  FixtureProofRealization,
  FixtureProofResultRecord,
  FixtureProofScope,
} from './fixture-proof-ledger.js';

/**
 * The connector id this durable port advertises.
 *
 * It is the same logical fixture provider identity the issuance port advertises, because it *is* that
 * provider seen through its proof port: one fixture provider owns the accepted issue and the typed
 * verdict of the slot reserved for it, and the two ports are the one identity's durable seams. No
 * stored intent, verification record or challenge moves when this transport takes over.
 */
export const FIXTURE_PROOF_CONNECTOR_ID = LOCAL_VERIFICATION_CONNECTOR_ID;

/**
 * A canonical server UUID: lowercase, hyphenated, in the one spelling the server issues.
 *
 * The scoped identity and correlation slots are UUID columns in the ledger, so anything else is not
 * an identifier this port may bind. A caller that supplies one of these in another case or shape is
 * refused instead of being silently normalised into a different identity.
 */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * One check of one precommitted slot.
 *
 * Every value is internal: the exact scope, the handle the server committed for that issue, the
 * opaque correlation it generated for the counted reservation, and the one supplied answer. The
 * correlation is never assigned from client input, and the answer is never stored or returned.
 */
export interface FixtureProofCheckCommand {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  /** The protected handle committed for this slot; it has to be the issuance's own stable handle. */
  readonly expectedHandle: string;
  /** The opaque, server-generated correlation of the counted reservation. */
  readonly correlation: string;
  /** The supplied proof. Compared in constant time and never persisted. */
  readonly answer: string;
  /**
   * The deadline the reservation was counted under, when the caller precommitted one.
   *
   * It is trusted server material, never client input: the slot's own `effectiveExpiresAt`, taken from
   * the committed reservation. The earlier of it and the accepted issue's deadline bounds this check,
   * so a slot cannot be checked past the deadline that was recorded when it was counted — even if the
   * issuance's own record still looks open.
   */
  readonly slotDeadline?: Date;
}

/** The read-only reconciliation read: exact scope and correlation, and no proof argument at all. */
export interface FixtureProofResultQuery extends FixtureProofScope {}

/** Why the provider did not check a slot. A refusal realizes no verdict and stores none. */
export type FixtureProofRefusal =
  /** The scoped identities, the correlation or the answer are not the bounded values this port takes. */
  | 'invalid_request'
  /** The provider's issuance ledger holds no acceptance for exactly this scope. */
  | 'unknown_slot'
  /** The expected handle is not the stable handle of the acceptance that stands for this scope. */
  | 'handle_mismatch'
  /** The slot's deadline had already passed when the check would have been realized. */
  | 'out_of_date';

export type FixtureProofCheckResult =
  /**
   * The verdict for this exact scope and correlation is durable. `realized` means this call wrote it;
   * `false` means it stood already, so no second check was realized.
   *
   * The returned identities and instant are the ones the provider's own record carries, not the
   * command's copy of them: a caller binds a verdict to its own slot by comparing these values.
   */
  | {
      readonly kind: 'checked';
      readonly companyId: string;
      readonly verificationId: string;
      readonly issueKey: string;
      readonly correlation: string;
      readonly outcome: FixtureProofOutcome;
      readonly observedAt: Date;
      readonly realized: boolean;
    }
  | { readonly kind: 'refused'; readonly reason: FixtureProofRefusal; readonly observedAt: Date }
  /** The provider could not record the call or its verdict: nothing is claimed. */
  | { readonly kind: 'unknown'; readonly reason: 'ledger_unavailable'; readonly observedAt: Date };

export type FixtureProofResultLookup =
  /** The verdict that stands for exactly this scope and correlation, as the provider recorded it. */
  | {
      readonly kind: 'found';
      readonly companyId: string;
      readonly verificationId: string;
      readonly issueKey: string;
      readonly correlation: string;
      readonly outcome: FixtureProofOutcome;
      readonly observedAt: Date;
    }
  /** No verdict is known for this scope, and none was decided here. */
  | { readonly kind: 'unknown'; readonly reason: 'absent' | 'invalid_request' | 'ledger_unavailable' };

/** The read-only view of the provider's issuance ledger this port may use. */
export interface FixtureIssuanceReadPort {
  readAcceptance(scope: FixtureAcceptanceScope): Promise<FixtureAcceptanceRecord | null>;
}

/** The separate fixture-only proof connector port: check, and read-only result lookup, nothing else. */
export interface FixtureProofConnector {
  readonly connectorId: string;
  readonly adapter: 'fixture';
  check(command: FixtureProofCheckCommand): Promise<FixtureProofCheckResult>;
  lookupResult(query: FixtureProofResultQuery): Promise<FixtureProofResultLookup>;
}

export interface FixtureProofConnectorOptions {
  /** The provider's own proof ledger. Its writes are the only durable effect of a check here. */
  readonly ledger: FixtureProofLedger;
  /** The provider's own issuance ledger, read-only: a slot is only checked against a real acceptance. */
  readonly issuance: FixtureIssuanceReadPort;
  /**
   * The same synthetic fixture key material the issuance port derives its handle under. A slot's
   * expected handle can only be this acceptance's stable handle. Never logged.
   */
  readonly handleKey: GuardFingerprintKey;
  /**
   * The one trusted local fixture answer, exactly as the pilot's local verification simulator holds
   * it. It is never logged, stored or returned, and it is only ever compared in constant time.
   */
  readonly answer: string;
  /** The injected server clock. Nothing here reads the wall clock. */
  readonly now: () => Date;
}

/**
 * The connector a local fixture composition constructs explicitly.
 *
 * The implementation is deterministic: one correlation realizes at most one verdict, every check entry
 * is counted separately, and the answer rule is the pilot's existing one.
 */
export function createFixtureProofConnector(
  options: FixtureProofConnectorOptions,
): FixtureProofConnector {
  return {
    connectorId: FIXTURE_PROOF_CONNECTOR_ID,
    adapter: 'fixture',

    async check(command: FixtureProofCheckCommand): Promise<FixtureProofCheckResult> {
      const enteredAt = options.now();

      // The entry is counted first, before deduplication or evaluation, so the count is independent of
      // the outcome. A ledger that cannot record it fails the call closed. A scoped value that is not a
      // canonical server UUID is written as a null slot: the count still happened, and no identifier is
      // invented for it.
      try {
        await options.ledger.appendInvocation({
          invocationId: randomUUID(),
          companyId: canonicalUuid(command.companyId),
          verificationId: canonicalUuid(command.verificationId),
          issueKey: canonicalUuid(command.issueKey),
          correlation: canonicalUuid(command.correlation),
          enteredAt,
        });
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable', observedAt: enteredAt };
      }

      const scope = bindable(command);
      if (scope === null) {
        return { kind: 'refused', reason: 'invalid_request', observedAt: options.now() };
      }

      // Deduplicate before anything is evaluated: a verdict that already stands for this correlation is
      // the answer, unchanged, and no second check is realized for it. A correlation is the server's
      // own reservation identity, so it can only ever realize one verdict, in one scope.
      let standing: FixtureProofResultRecord | null;
      try {
        standing = await options.ledger.readResult(scope);
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable', observedAt: options.now() };
      }
      if (standing !== null) return checked(standing, false);

      // A slot is checked only against a real acceptance of the provider's own issuance ledger, for
      // exactly this scope. An absent acceptance is nothing this port may check.
      let acceptance: FixtureAcceptanceRecord | null;
      try {
        acceptance = await options.issuance.readAcceptance(scope);
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable', observedAt: options.now() };
      }
      if (acceptance === null) {
        return { kind: 'refused', reason: 'unknown_slot', observedAt: options.now() };
      }

      // The instant the verdict would be realized is sampled *here*: after the entry committed and after
      // the issuance lookup answered. Both are independent, potentially slow reads, so a deadline
      // judged against an earlier instant could check a slot that is already out of date.
      const observedAt = options.now();

      // Fail closed for out-of-date slots: a check whose deadline has passed by the instant its verdict
      // would be realized is never made, and it is refused after its entry was counted. The earlier of
      // the accepted issue's deadline and the deadline the reservation was counted under bounds it.
      const slotDeadline = command.slotDeadline;
      const deadline =
        slotDeadline instanceof Date && Number.isFinite(slotDeadline.getTime())
          ? Math.min(acceptance.expiresAt.getTime(), slotDeadline.getTime())
          : acceptance.expiresAt.getTime();
      if (deadline <= observedAt.getTime()) {
        return { kind: 'refused', reason: 'out_of_date', observedAt };
      }

      // The handle the caller committed has to be this acceptance's own stable handle, derived under
      // the fixture handle key with the same domain-separated rule the issuance port answers with.
      if (!constantTimeEquals(command.expectedHandle, issuanceHandle(acceptance, options.handleKey))) {
        return { kind: 'refused', reason: 'handle_mismatch', observedAt };
      }

      // The one thing checked: the trusted local fixture answer, with the pilot's existing constant-time
      // rule. Neither the answer nor its hash is stored or returned.
      const outcome: FixtureProofOutcome = constantTimeEquals(command.answer.trim(), options.answer)
        ? 'matched'
        : 'mismatched';

      let realized: FixtureProofRealization;
      try {
        realized = await options.ledger.recordResult({ ...scope, outcome, observedAt });
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable', observedAt };
      }
      // A concurrent duplicate that realized the row first is the authority: this call answers with the
      // verdict that stands, and did not realize a second one.
      return checked(realized.result, realized.kind === 'realized');
    },

    async lookupResult(query: FixtureProofResultQuery): Promise<FixtureProofResultLookup> {
      const scope = bound(query);
      if (scope === null) return { kind: 'unknown', reason: 'invalid_request' };

      let standing: FixtureProofResultRecord | null;
      try {
        standing = await options.ledger.readResult(scope);
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable' };
      }
      if (standing === null) return { kind: 'unknown', reason: 'absent' };
      return {
        kind: 'found',
        companyId: standing.companyId,
        verificationId: standing.verificationId,
        issueKey: standing.issueKey,
        correlation: standing.correlation,
        outcome: standing.outcome,
        observedAt: standing.observedAt,
      };
    },
  };
}

/** One durable verdict as this port answers it. No handle, answer or hash is carried. */
function checked(result: FixtureProofResultRecord, realized: boolean): FixtureProofCheckResult {
  return {
    kind: 'checked',
    companyId: result.companyId,
    verificationId: result.verificationId,
    issueKey: result.issueKey,
    correlation: result.correlation,
    outcome: result.outcome,
    observedAt: result.observedAt,
    realized,
  };
}

/** The exact scope and correlation, or null when one of them is not a canonical UUID. */
function bound(scope: FixtureProofScope): FixtureProofScope | null {
  const companyId = canonicalUuid(scope.companyId);
  const verificationId = canonicalUuid(scope.verificationId);
  const issueKey = canonicalUuid(scope.issueKey);
  const correlation = canonicalUuid(scope.correlation);
  if (companyId === null || verificationId === null || issueKey === null || correlation === null) {
    return null;
  }
  return { companyId, verificationId, issueKey, correlation };
}

/** The command's bound values, or null when a scoped value or the answer is unusable. */
function bindable(command: FixtureProofCheckCommand): FixtureProofScope | null {
  if (typeof command.answer !== 'string') return null;
  if (typeof command.expectedHandle !== 'string') return null;
  return bound(command);
}

/** The value when it is a canonical server UUID, and null otherwise. */
function canonicalUuid(value: string): string | null {
  return typeof value === 'string' && CANONICAL_UUID.test(value) ? value : null;
}
