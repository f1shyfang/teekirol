/**
 * The fixture-only Conversations challenge-issuance connector.
 *
 * The approved specification splits issuance into `prepared → contacting → active` and requires the
 * provider call to be claimed durably before it happens and to recover, after a crash, only by a
 * read-only lookup of the original issue key. The platform's `VerificationProvider` cannot carry
 * that: its start is log-only and it has neither durable acceptance nor a lookup by key. This port is
 * therefore separate and fixture-only, and it has exactly two operations — `issue` and `lookup`. It
 * has no proof check and no delivery: no code, no SMS, no outbound message.
 *
 * `issue` takes the immutable issue key an earlier stage already committed, the scoped tenant and
 * verification identity, and the issued deadline. It records one provider invocation, validates the
 * binding, refuses anything already out of date against the injected clock, and commits the one
 * authoritative acceptance under that key before answering. `lookup` is a plain SELECT of that exact
 * binding: an absent row is `unknown`, it never issues, it adds no invocation, and it never presents
 * a recovered acceptance as a new delivery.
 *
 * Two instants govern an issue, and neither is the wall clock. The entry instant is sampled first and
 * written with the invocation. The instant the acceptance is realized is sampled again *after* that
 * entry has committed, because recording the entry is the one independent, slow effect in this
 * sequence: a deadline judged against the earlier instant could accept work that is already out of
 * date by the time the provider answers. A key that is realized for another verification identity is
 * a mismatch — a nonacceptance — and the standing row is never rewritten.
 *
 * The scoped identities are canonical server UUIDs. Only those are bound to the ledger; a value that
 * is not one is refused before it can be recorded, and the entry it already counted carries a null
 * slot there rather than an invented identifier.
 *
 * The handle is a domain-separated deterministic derivation from synthetic fixture key material and
 * the scoped identity, so it is stable across clients and process restarts and reveals nothing. It is
 * never logged, and the provider ledger never holds it.
 */
import { createHmac, randomUUID } from 'node:crypto';

import type { GuardFingerprintKey } from '@teekirol/guardrails';

import { LOCAL_VERIFICATION_CONNECTOR_ID } from '../concierge/verification.js';
import type {
  FixtureAcceptanceRealization,
  FixtureAcceptanceRecord,
  FixtureIssuanceLedger,
} from './fixture-issuance-ledger.js';

/**
 * The connector id this durable port advertises.
 *
 * It is the same logical fixture provider identity the local pilot already records on every prepared
 * intent, because it *is* that provider seen through its durable port: a stored intent's
 * `connectorId` still names the one provider this deployment would call, and this pass fences its
 * claim against that stored value. Only the transport behind the identity is new — the platform's
 * `VerificationProvider` has neither durable acceptance nor a lookup by key — so nothing about the
 * intent's metadata changes, and no legacy issue or proof code is routed through here.
 */
export const FIXTURE_ISSUANCE_CONNECTOR_ID = LOCAL_VERIFICATION_CONNECTOR_ID;

const HANDLE_DOMAIN = 'teekirol.conversations.fixture-issuance-handle.v1';
const HANDLE_PREFIX = 'fxh_';
const SEPARATOR = '\u0000';
/**
 * A canonical server UUID: lowercase, hyphenated, in the one spelling the server issues.
 *
 * The scoped identity slots are UUID columns in the ledger, so anything else is not an identifier
 * this port may bind. A caller that supplies one of these in another case or shape is refused
 * instead of being silently normalised into a different identity.
 */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The scoped key every issue binds to: tenant, verification identity and immutable issue key. */
export interface FixtureIssuanceScope {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
}

/** One issue: the scoped key plus the deadline the server authority bound to it. */
export interface FixtureIssueCommand extends FixtureIssuanceScope {
  readonly expiresAt: Date;
}

/** Why the provider did not accept an issue. This call realized no acceptance. */
export type FixtureIssuanceRefusal =
  /** The scoped identities or the deadline are not the bounded server values this port takes. */
  | 'invalid_request'
  /** The deadline had already passed when the acceptance would have been realized. */
  | 'out_of_date'
  /** The key already holds an acceptance for a different deadline; it is not rewritten. */
  | 'conflict'
  /**
   * The key is realized for another verification identity. That standing acceptance is this caller's
   * nonacceptance: it is not rewritten, and it is not answered as this caller's delivery.
   */
  | 'binding_mismatch';

export type FixtureIssueResult =
  /**
   * The acceptance for this key is durable. `recovered` means it stood already: no new delivery.
   *
   * The returned identities are the ones the provider's own record carries, not the command's copy
   * of them: an acceptance is only ever this caller's while it names the exact company, verification
   * and issue key the provider committed under, so a caller that has to bind an acceptance to its own
   * intent compares these values instead of trusting what it sent.
   */
  | {
      readonly kind: 'accepted';
      readonly companyId: string;
      readonly verificationId: string;
      readonly issueKey: string;
      readonly handle: string;
      readonly acceptedAt: Date;
      readonly expiresAt: Date;
      readonly recovered: boolean;
    }
  | { readonly kind: 'refused'; readonly reason: FixtureIssuanceRefusal; readonly observedAt: Date }
  /** The provider could not record the call or its acceptance: nothing is claimed. */
  | { readonly kind: 'unknown'; readonly reason: 'ledger_unavailable'; readonly observedAt: Date };

export type FixtureIssuanceLookup =
  /** The acceptance that stands for exactly this scope, as the provider's own record carries it. */
  | {
      readonly kind: 'accepted';
      readonly companyId: string;
      readonly verificationId: string;
      readonly issueKey: string;
      readonly handle: string;
      readonly acceptedAt: Date;
      readonly expiresAt: Date;
    }
  /** No authoritative acceptance is known for this key, and none was created here. */
  | { readonly kind: 'unknown'; readonly reason: 'absent' | 'invalid_request' | 'ledger_unavailable' };

/** The separate fixture-only connector port: issue and read-only lookup, and nothing else. */
export interface FixtureIssuanceConnector {
  readonly connectorId: string;
  readonly adapter: 'fixture';
  issue(command: FixtureIssueCommand): Promise<FixtureIssueResult>;
  lookup(scope: FixtureIssuanceScope): Promise<FixtureIssuanceLookup>;
}

export interface FixtureIssuanceConnectorOptions {
  /** The provider's own ledger. Its writes are the only durable effect of this connector. */
  readonly ledger: FixtureIssuanceLedger;
  /** Synthetic fixture key material for the handle, in its own domain. Never logged. */
  readonly handleKey: GuardFingerprintKey;
  /** The injected server clock. Nothing here reads the wall clock. */
  readonly now: () => Date;
}

/**
 * The connector a local fixture composition constructs explicitly.
 *
 * The implementation is deterministic: one scoped key yields one handle, one counted invocation per
 * issue call and at most one realized acceptance, whatever happens to the caller and however often
 * it is called.
 */
export function createFixtureIssuanceConnector(
  options: FixtureIssuanceConnectorOptions,
): FixtureIssuanceConnector {
  return {
    connectorId: FIXTURE_ISSUANCE_CONNECTOR_ID,
    adapter: 'fixture',

    async issue(command: FixtureIssueCommand): Promise<FixtureIssueResult> {
      const enteredAt = options.now();

      // The entry is counted first, before any validation or delivery, so the invocation count is
      // independent of the outcome. A ledger that cannot record it fails the call closed. A scoped
      // identity that is not a canonical server UUID is written as a null slot: the count still
      // happened, and no identifier is invented for it.
      try {
        await options.ledger.appendInvocation({
          invocationId: randomUUID(),
          companyId: canonicalUuid(command.companyId),
          verificationId: canonicalUuid(command.verificationId),
          issueKey: canonicalUuid(command.issueKey),
          enteredAt,
        });
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable', observedAt: enteredAt };
      }

      // The acceptance instant is sampled again, after the entry committed. Recording the entry is
      // the one independent, potentially slow effect of this sequence, so a deadline judged against
      // the earlier instant could accept work that is out of date by the time the provider answers.
      const observedAt = options.now();

      const scope = claimable(command);
      if (scope === null) return { kind: 'refused', reason: 'invalid_request', observedAt };
      // Fail closed for out-of-date work: an issue whose deadline has passed by the instant the
      // acceptance would be realized is never accepted, and it is refused after its entry was counted.
      if (scope.expiresAt.getTime() <= observedAt.getTime()) {
        return { kind: 'refused', reason: 'out_of_date', observedAt };
      }

      let realized: FixtureAcceptanceRealization;
      try {
        realized = await options.ledger.realizeAcceptance({ ...scope, acceptedAt: observedAt });
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable', observedAt };
      }

      // The key is realized for another verification identity: that is this caller's nonacceptance,
      // and the standing row is left exactly as it is.
      if (realized.kind === 'mismatched') {
        return { kind: 'refused', reason: 'binding_mismatch', observedAt };
      }

      // A key that already realized the same deadline keeps that acceptance and its instant; a key
      // bound to another deadline is a conflict, never a rewritten acceptance.
      const standing = realized.acceptance;
      if (standing.expiresAt.getTime() !== scope.expiresAt.getTime()) {
        return { kind: 'refused', reason: 'conflict', observedAt };
      }
      return {
        kind: 'accepted',
        companyId: standing.companyId,
        verificationId: standing.verificationId,
        issueKey: standing.issueKey,
        handle: issuanceHandle(standing, options.handleKey),
        acceptedAt: standing.acceptedAt,
        expiresAt: standing.expiresAt,
        recovered: realized.kind === 'standing',
      };
    },

    async lookup(scope: FixtureIssuanceScope): Promise<FixtureIssuanceLookup> {
      const key = scopedKey(scope);
      if (key === null) return { kind: 'unknown', reason: 'invalid_request' };

      let standing: FixtureAcceptanceRecord | null;
      try {
        standing = await options.ledger.readAcceptance(key);
      } catch {
        return { kind: 'unknown', reason: 'ledger_unavailable' };
      }
      if (standing === null) return { kind: 'unknown', reason: 'absent' };
      return {
        kind: 'accepted',
        companyId: standing.companyId,
        verificationId: standing.verificationId,
        issueKey: standing.issueKey,
        handle: issuanceHandle(standing, options.handleKey),
        acceptedAt: standing.acceptedAt,
        expiresAt: standing.expiresAt,
      };
    },
  };
}

/**
 * The stable, opaque handle of one scoped issue key.
 *
 * It is derived under a domain of its own from the fixture key material and the scoped identity
 * only, so it is the same for every client and every process that looks the key up, and it is
 * unrelated to every other digest in this codebase. It is never logged or stored.
 */
export function issuanceHandle(scope: FixtureIssuanceScope, key: GuardFingerprintKey): string {
  const digest = createHmac('sha256', key.secret)
    .update(HANDLE_DOMAIN, 'utf8')
    .update(SEPARATOR, 'utf8')
    .update(scope.companyId, 'utf8')
    .update(SEPARATOR, 'utf8')
    .update(scope.verificationId, 'utf8')
    .update(SEPARATOR, 'utf8')
    .update(scope.issueKey, 'utf8')
    .digest('base64url');
  return `${HANDLE_PREFIX}${digest}`;
}

/** The scoped identities as this port takes them, or null when one is not a canonical UUID. */
function scopedKey(scope: FixtureIssuanceScope): FixtureIssuanceScope | null {
  const companyId = canonicalUuid(scope.companyId);
  const verificationId = canonicalUuid(scope.verificationId);
  const issueKey = canonicalUuid(scope.issueKey);
  if (companyId === null || verificationId === null || issueKey === null) return null;
  return { companyId, verificationId, issueKey };
}

/** The command as a claimable scope, or null when a bound value or its deadline is unusable. */
function claimable(
  command: FixtureIssueCommand,
): (FixtureIssuanceScope & { readonly expiresAt: Date }) | null {
  const key = scopedKey(command);
  if (key === null) return null;
  if (!(command.expiresAt instanceof Date) || !Number.isFinite(command.expiresAt.getTime())) {
    return null;
  }
  return { ...key, expiresAt: command.expiresAt };
}

/** The value when it is a canonical server UUID, and null otherwise. */
function canonicalUuid(value: string): string | null {
  return typeof value === 'string' && CANONICAL_UUID.test(value) ? value : null;
}