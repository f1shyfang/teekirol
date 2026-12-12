import type { ConversationScope } from '@teekirol/db';

import {
  parseBearerCredential,
  parseSubjectHeader,
  type ConversationBearerCredential,
  type CredentialParseResult,
} from './credential.js';
import { isCanonicalUuid } from './identifiers.js';
import {
  compareCredentialDigest,
  subjectBindings as deriveSubjectBindings,
  type SubjectBinding,
  type SubjectScopeTuple,
  type VersionedKeyring,
} from './keyring.js';
import {
  conversationFailure,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';
import type { ConversationCredentialReader } from './ports.js';
import {
  intersectScopes,
  requiredScopesFor,
  type ConversationOperation,
} from './scopes.js';

/**
 * Per-request authentication for the Conversations surface.
 *
 * The decision is split into the three checks the spec orders, because a later HTTP adapter has
 * to answer them differently: credential (401), route scope (403) and subject syntax (400).
 * `authenticate` composes them in that order for a mounted route; the start service calls the
 * steps itself so it can re-run them around its transaction.
 *
 * A credential is verified *before* any scope or expiry short-circuit: the keyed digest is
 * compared in constant time against the digest stored for the kid, and an absent kid is compared
 * against the ring's dummy digest. The stored tuple is then checked against the company and
 * endpoint this composition was configured with — independently of any row — so a valid
 * credential belonging to a sibling company or another endpoint of the same deployment grants
 * nothing here even though its kid and principal agree with each other. Scope evaluation reads
 * the live rows after that, so an expired or empty grant still costs one comparison and cannot
 * be distinguished from a wrong secret by response shape or by which read happens; the effective
 * set itself keeps the principal ceiling's declaration order.
 */

export interface AuthenticatedConversationAccess {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly kidId: string;
  /** Live effective scopes: the intersection of the principal ceiling and the kid grant. */
  readonly scopes: readonly ConversationScope[];
  readonly authenticatedAt: Date;
}

export type ConversationCredentialOutcome =
  | { readonly ok: true; readonly access: AuthenticatedConversationAccess }
  | ConversationFailure;

export interface AuthorizedConversationRequest {
  readonly access: AuthenticatedConversationAccess;
  /** The current-version binding first, then every retained version; never the raw subject. */
  readonly subjectBindings: readonly SubjectBinding[];
}

export type ConversationRequestAuthOutcome =
  | { readonly ok: true; readonly request: AuthorizedConversationRequest }
  | ConversationFailure;

export interface ConversationAuthenticatorOptions {
  readonly store: ConversationCredentialReader;
  readonly credentialKeys: VersionedKeyring;
  readonly subjectKeys: VersionedKeyring;
  /**
   * The one company this composition serves, configured separately from the store.
   *
   * It is required, not derived from a row: a principal or kid row naming this company is only
   * an assertion by that row, and a row of a sibling company must not authenticate here just
   * because its own kid and principal rows agree with each other.
   */
  readonly companyId: string;
  /**
   * The configured endpoint every principal and kid of this composition is pinned to.
   *
   * Required for the same reason: the endpoint is a property of the running composition, so a
   * stored row cannot introduce another one.
   */
  readonly endpoint: string;
  readonly now?: () => Date;
}

export interface ConversationAuthHeaders {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
}

/** The endpoint shape the configuration and the provisioner both enforce. */
const ENDPOINT_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

/** The one bounded Retry-After a temporary read failure answers with, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;

export class ConversationAuthenticator {
  private readonly store: ConversationCredentialReader;
  private readonly credentialKeys: VersionedKeyring;
  private readonly subjectKeys: VersionedKeyring;
  private readonly companyId: string;
  private readonly endpoint: string;
  private readonly now: () => Date;

  constructor(options: ConversationAuthenticatorOptions) {
    if (!isCanonicalUuid(options.companyId)) {
      throw new TypeError('the authenticator needs the canonical company id this composition serves');
    }
    if (!ENDPOINT_PATTERN.test(options.endpoint)) {
      throw new TypeError('the authenticator needs the configured endpoint of this composition');
    }
    this.store = options.store;
    this.credentialKeys = options.credentialKeys;
    this.subjectKeys = options.subjectKeys;
    this.companyId = options.companyId;
    this.endpoint = options.endpoint;
    this.now = options.now ?? (() => new Date());
  }

  parseAuthorization(header: string | null | undefined): CredentialParseResult {
    return parseBearerCredential(header);
  }

  /**
   * Verify one parsed credential against the live kid and principal rows.
   *
   * The failure reason distinguishes an absent kid from a wrong secret for telemetry only; both
   * are the same 401 to the caller.
   */
  async authenticateCredential(
    credential: ConversationBearerCredential,
  ): Promise<ConversationCredentialOutcome> {
    const now = this.now();
    let record: Awaited<ReturnType<ConversationCredentialReader['readCredential']>>;
    try {
      record = await this.store.readCredential(credential.kid);
    } catch (error) {
      // A failed read is never an authorization and never escapes as a raw error. A row contract
      // this release cannot read (a stored scope member it does not know) and an unavailable
      // store are both a bounded 503 with one bounded Retry-After, so the caller learns nothing
      // about which read failed; the reason is telemetry only and names no stored value.
      const reason: ConversationFailureReason =
        error instanceof TypeError ? 'credential_scope_unknown' : 'persistence_unavailable';
      return conversationFailure('temporarily_unavailable', reason, {
        retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
      });
    }

    // Always exactly one constant-time comparison over the decoded 32-byte digest. An absent
    // kid is compared against the dummy digest, so the work does not depend on the id existing.
    const matched = compareCredentialDigest(
      this.credentialKeys,
      credential.secret,
      record === null ? null : { digestHex: record.keyDigest, keyVersion: record.digestKeyVersion },
    );
    if (record === null) return invalidCredential('unknown_kid');
    if (!matched) return invalidCredential('secret_mismatch');

    // Only now, after the comparison, is the stored tuple judged. The kid must name its own
    // principal, and both rows must name *this* composition's configured company and endpoint:
    // a valid credential of a sibling company, or of another endpoint of this deployment, is
    // not this composition's credential and grants nothing.
    const kidInThisComposition =
      record.companyId === this.companyId && record.endpoint === this.endpoint;
    const principalInThisComposition =
      record.principal.companyId === this.companyId &&
      record.principal.endpoint === this.endpoint;
    if (
      !kidInThisComposition ||
      !principalInThisComposition ||
      record.principalId !== record.principal.principalId
    ) {
      return invalidCredential('principal_binding_mismatch');
    }
    if (record.principal.retiredAt !== null) return invalidCredential('principal_retired');
    if (record.revokedAt !== null) return invalidCredential('kid_revoked');
    if (record.expiresAt !== null && record.expiresAt.getTime() <= now.getTime()) {
      return invalidCredential('kid_expired');
    }

    return {
      ok: true,
      access: {
        companyId: this.companyId,
        principalId: record.principalId,
        endpoint: this.endpoint,
        kidId: record.kidId,
        // The intersection keeps the ceiling's declared order, so the logged set is stable.
        scopes: intersectScopes(record.principal.scopeCeiling, record.scopes),
        authenticatedAt: now,
      },
    };
  }

  /**
   * The route-scope check, on the live effective scopes.
   *
   * Each required scope is evaluated on its own: a kid granted `verify` alone cannot satisfy a
   * `send` route, and the handoff route needs both read and send.
   */
  authorizeOperation(
    access: AuthenticatedConversationAccess,
    operation: ConversationOperation,
  ): ConversationFailure | null {
    const required = requiredScopesFor(operation);
    if (required.every((scope) => access.scopes.includes(scope))) return null;
    return conversationFailure('insufficient_scope', 'missing_scope');
  }

  /** One explicit scope, for the verification routes that must never borrow send or read. */
  authorizeScope(
    access: AuthenticatedConversationAccess,
    scope: ConversationScope,
  ): ConversationFailure | null {
    if (access.scopes.includes(scope)) return null;
    return conversationFailure('insufficient_scope', 'missing_scope');
  }

  /**
   * Parse the subject and derive the bounded set of versioned bindings for it.
   *
   * The subject itself is dropped here: only the keyed HMACs travel onward, and the current
   * version is first so a write prefers it.
   */
  bindSubject(
    header: string | null | undefined,
    access: AuthenticatedConversationAccess,
  ): { readonly ok: true; readonly subjectBindings: readonly SubjectBinding[] } | ConversationFailure {
    const subject = parseSubjectHeader(header);
    if (!subject.ok) return conversationFailure('invalid_request', subject.reason);
    const scope: SubjectScopeTuple = {
      companyId: access.companyId,
      principalId: access.principalId,
      endpoint: access.endpoint,
    };
    return {
      ok: true,
      subjectBindings: deriveSubjectBindings(this.subjectKeys, subject.subject, scope),
    };
  }

  /** The three checks in the spec's order, for a mounted v1 route. */
  async authenticate(
    headers: ConversationAuthHeaders,
    operation: ConversationOperation,
  ): Promise<ConversationRequestAuthOutcome> {
    const parsed = this.parseAuthorization(headers.authorization);
    if (!parsed.ok) return invalidCredential(parsed.reason);
    const authenticated = await this.authenticateCredential(parsed.credential);
    if (!authenticated.ok) return authenticated;
    const scopeFailure = this.authorizeOperation(authenticated.access, operation);
    if (scopeFailure !== null) return scopeFailure;
    const bound = this.bindSubject(headers.subject, authenticated.access);
    if (!bound.ok) return bound;
    return { ok: true, request: { access: authenticated.access, subjectBindings: bound.subjectBindings } };
  }
}

function invalidCredential(reason: ConversationFailureReason): ConversationFailure {
  return conversationFailure('invalid_credential', reason);
}
