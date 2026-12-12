import type {
  ConciergeStore,
  ConciergeTransactionScope,
  ConversationScope,
} from '@teekirol/db';
import type { GuardReasonCode } from '@teekirol/shared-types';

import type { AuthorizedConversationRequest } from '../authenticator.js';
import type { ConversationFoundation } from '../foundation.js';
import type { WebContentGate } from '../../guardrails/content-gate.js';
import { isCanonicalUuidV4 } from '../identifiers.js';
import { lockedConversationRefusal, lockedGrantRefusal } from '../locked-access.js';
import { conversationFailure, utcIso, type ConversationFailure } from '../outcomes.js';
import { CONVERSATION_REQUIRED_SCOPES, toPrismaScope } from '../scopes.js';
import {
  parseConversationNoQuery,
  parseConversationPageQuery,
  parseConversationWireBody,
  type ConversationMessagePageQuery,
  type ConversationParsedBody,
} from './body.js';
import {
  checkConversationIdentityEncoding,
  checkConversationJsonMediaType,
  type ConversationWireHeaders,
} from './headers.js';
import type { ConversationWireRequest } from './raw-body.js';
import {
  matchConversationRoute,
  validateConversationPathIdentifiers,
  type ConversationOperationRoute,
} from './routing.js';
import {
  conversationFailureAnswer,
  conversationSuccessAnswer,
  conversationTemporaryAnswer,
  type ConversationWireAnswer,
  type ConversationWireSuccess,
} from './wire-answer.js';
import { conversationWireRefusal, type ConversationWireRefusal } from './wire-errors.js';

/**
 * The one application policy behind the eight declared v1 operations.
 *
 * This module is the whole ordered decision of a mounted request, in the order the contract fixes, and
 * it is the only place in the wire layer that reads a credential, spends a budget, locks a
 * conversation or calls an application service. A controller declares routes and nothing else: it
 * hands the captured request here and writes the answer it gets back.
 *
 * What it reads, in this order, and why the order is the contract's:
 *
 * 1. the method and path, which decide whether this is one of the eight at all;
 * 2. the credential (401), the route scope (403) and the subject syntax (400), through the existing
 *    authenticator, so a mounted request answers exactly what every service already answers;
 * 3. the path identifiers' syntax (400), so a malformed C, M, H or S is refused before any row is read;
 * 4. the shared scoped budget (429) and then conversation ownership (404), in one store transaction
 *    with the principal row locked, so a flood is refused before it can make anything to flood, a 429
 *    precedes any statement about a resource, and an absent or retired grant is answered as a
 *    credential failure rather than as a bucket that is merely full;
 * 5. zero body bytes on a bodyless operation, the coding and media type, the JSON syntax and the
 *    query and DTO shape (400, 413 or 415), all on the bytes the pre-parser adapter captured;
 * 6. the operation itself, through the existing application service, which authenticates and locks
 *    again for whatever it does;
 * 7. the exact public projection of what came back.
 *
 * Two rules hold across all of it:
 *
 * - **No content decision for traffic that is not both authenticated and owned.** Audit happens at
 *   step 5 and step 6 only, on a scope the store itself established, and the reference it writes is the
 *   opaque request id — never a value, a cursor, a code or an identifier the caller supplied.
 * - **No dependency failure escapes.** A store, guard or service that throws is answered with one
 *   bounded 503, because an exception is not a decision about the request.
 *
 * The policy holds no per-request state: every input is an argument, so one instance serves every
 * request and a controller cannot confuse two of them.
 */

/**
 * The Nest provider token the composed wire policy is registered under.
 *
 * The enabled fixture's module binds exactly this token beside the controller, and the controller
 * injects it: a mount that failed to bind the policy fails at boot instead of answering with an empty
 * decision. No other boot resolves it.
 */
export const CONVERSATION_WIRE_POLICY = 'teekirol.conversations.wire-policy';

/**
 * The logical session scope of a start refusal.
 *
 * A start has no conversation yet — the contract's audit scope for it is principal, endpoint and
 * subject — so a refusal that belongs to no conversation is recorded against a scope derived from the
 * principal alone. It names a principal, never a subject, a token or anything a caller wrote.
 */
const PRINCIPAL_AUDIT_SCOPE_PREFIX = 'conversations-principal:';

/** The one bounded wait every temporary answer of this layer carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;

export interface ConversationWirePolicyOptions {
  /** The composed application services: authentication, start, send, read, proof and handoff. */
  readonly foundation: ConversationFoundation;
  /** The composition's own store: the only way this layer touches a row. */
  readonly store: ConciergeStore;
  /** The composition's content gate: the only writer of a refusal decision. */
  readonly contentGate: WebContentGate;
  /** The injected server clock, so an owned scope's grant and retention are judged on its instant. */
  readonly now?: () => Date;
}

/**
 * One captured request, as the transport hands it over.
 *
 * The bytes, the request id and the instant come from the pre-parser adapter's own capture, so the
 * shape checks run on exactly the entity that was bounded. The header reading comes from the raw header
 * list, so a repeated credential or media type is still visible here.
 */
export interface ConversationWireRequestInput {
  readonly method: string | null | undefined;
  readonly url: string | null | undefined;
  readonly headers: ConversationWireHeaders;
  readonly request: ConversationWireRequest;
}

/** The request as the services take it: the caller's own headers, and no re-derived value. */
interface WireHeadersForService {
  readonly authorization: string | null;
  readonly subject: string | null;
  readonly idempotencyKey: string | null;
}

/** One retained subject digest, as the ownership step read it from the authenticated request. */
interface AliasRef {
  readonly keyVersion: string;
  readonly subjectHmac: string;
}

/** What the ownership step established, and everything a later audit scope may name. */
interface OwnedScope {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly kidId: string;
  /** The conversation's own session, or the principal-derived scope for a start. */
  readonly auditSessionId: string;
  readonly conversationId: string | null;
  readonly caseId: string | null;
  /** The route the scope was established for, so a later audit re-checks the same route scope. */
  readonly route: ConversationOperationRoute;
  /** The presented subject digests, so a later audit re-acquires exactly the same aliases. */
  readonly aliases: readonly AliasRef[];
}

type OwnershipOutcome =
  | { readonly ok: true; readonly scope: OwnedScope }
  | { readonly ok: false; readonly failure: ConversationFailure };

/**
 * What the audit transaction answers: the decision was written, the ledger could not take it, or the
 * caller no longer owns what the refusal was about.
 */
type AuditOutcome =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused'; readonly failure: ConversationFailure };

type ShapeOutcome =
  | {
      readonly kind: 'ok';
      readonly body: ConversationParsedBody;
      readonly query: ConversationMessagePageQuery | null;
    }
  | { readonly kind: 'refused'; readonly failure: ConversationFailure };

/**
 * The budget group one operation is spent from.
 *
 * The mapping is closed and explicit: a start is spent from the start bucket, a proof submission or its
 * exact retry from the proof bucket — the two abuse paths that span new conversations — and everything
 * else from the general bucket. A new operation cannot arrive without a group.
 */
function budgetGroup(operation: ConversationOperationRoute['operation']): 'start' | 'proof' | 'general' {
  switch (operation) {
    case 'start':
      return 'start';
    case 'verify':
    case 'verify_retry':
      return 'proof';
    default:
      return 'general';
  }
}

/**
 * The refusal a locked grant still owes, for every scope the route requires.
 *
 * Each scope is proved on the rows the lock read, at the instant read beside them, so a credential that
 * expired, was revoked or lost a scope while this call waited keeps its own `401`/`403` precedence over
 * the `404` an absent or retired resource would answer.
 */
function lockedGrantFailure(
  route: ConversationOperationRoute,
  principal: Parameters<typeof lockedGrantRefusal>[0],
  kid: Parameters<typeof lockedGrantRefusal>[1],
  at: Date,
): ConversationFailure | null {
  for (const wireScope of CONVERSATION_REQUIRED_SCOPES[route.scopeOperation]) {
    const scope: ConversationScope | null = toPrismaScope(wireScope);
    // A scope name this release cannot map would silently prove nothing: refuse instead.
    if (scope === null) return conversationFailure('insufficient_scope', 'missing_scope');
    const refusal = lockedGrantRefusal(principal, kid, scope, at);
    if (refusal !== null) return refusal;
  }
  return null;
}

/**
 * A wire shape refusal as the typed failure the ordered answer is built from.
 *
 * The code — and so the status — is the refusal's own, taken from the shared table; the reason is this
 * layer's bounded vocabulary for which check refused, and it is internal telemetry only.
 */
function shapeFailure(refusal: ConversationWireRefusal): ConversationFailure {
  if (refusal.code === 'payload_too_large') {
    return conversationFailure('payload_too_large', 'wire_body_too_large');
  }
  if (refusal.code === 'unsupported_media_type') {
    return conversationFailure('unsupported_media_type', 'wire_media_refused');
  }
  const queryRefused =
    refusal.code === 'invalid_cursor' || refusal.reason.startsWith('query_');
  return conversationFailure(refusal.code, queryRefused ? 'wire_query_refused' : 'wire_shape_refused');
}

/**
 * The guard reason one wire refusal is recorded under.
 *
 * The mapping is into the existing registry, so a refusal never invents vocabulary: an unavailable
 * media type or coding is the encoding rule, an oversized body is the size rule, and every malformed
 * shape is the shape rule.
 */
function shapeRefusalReason(failure: ConversationFailure): GuardReasonCode {
  if (failure.code === 'unsupported_media_type') return 'unsupported_encoding';
  if (failure.code === 'payload_too_large') return 'body_too_large';
  return 'invalid_request_shape';
}

/**
 * The guard reason a service's own domain refusal is recorded under, when the service does not record
 * one itself.
 *
 * The send service already writes its own decisions in the transaction that refuses — the content and
 * size refusals, the occupied turn, a shape-refused message id and a conflicting replay — so those codes
 * are deliberately absent here: a second decision for one request would be noise, not an audit. In
 * particular `message_conflict` is absent: the intake service records that conflict as
 * `replay_conflict` in the transaction that refuses it, so auditing it here as well would write the
 * same refusal twice. What is left is the vocabulary the start, proof, read and handoff paths answer
 * without a ledger write of their own, and each of those codes maps to a code the guardrail registry
 * already declares.
 *
 * Nothing else is audited at this boundary. A `not_found` is the contract's resource answer rather than
 * a content decision, and a credential, scope, path or budget refusal happens before this stage exists.
 */
const DOMAIN_REFUSAL_REASONS: Partial<Record<string, GuardReasonCode>> = {
  verification_required: 'verification_required',
  verification_unavailable: 'challenge_not_pending',
  handoff_closed: 'authority_missing',
  replay_unavailable: 'replay_conflict',
  intake_not_committed: 'replay_conflict',
};

/**
 * The guard reason one service's refusal is recorded under here, or `undefined` when this layer must
 * record nothing.
 *
 * Almost every code of the table above answers without a ledger write of its own, so this boundary
 * writes the one decision. The exception is the intake service's case-authority refusal of a new
 * message on an already-attached case: that service writes its own decision in the transaction that
 * refuses — under exactly the reason of the terminal or pending proof it judged — so a second write
 * here would be the same refusal recorded twice for one request. Both of that refusal's codes are
 * therefore its own, and the boundary records neither.
 */
function domainRefusalReason(
  route: ConversationOperationRoute,
  failure: ConversationFailure,
): GuardReasonCode | undefined {
  if (
    route.operation === 'send' &&
    (failure.code === 'verification_required' || failure.code === 'verification_unavailable')
  ) {
    return undefined;
  }
  return DOMAIN_REFUSAL_REASONS[failure.code];
}

/** The 503 a composition without the service an operation needs answers. */
function missingServiceFailure(): ConversationFailure {
  return conversationFailure('temporarily_unavailable', 'persistence_unavailable', {
    retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
  });
}

/** The one refusal a start's or a retry's path/header key may answer with. */
function startKeyRefusal(): ConversationWireRefusal {
  return conversationWireRefusal('invalid_request', 'malformed_start_key');
}

/**
 * Whether the dispatch's outcome is a failure.
 *
 * A success carries no `ok` field at all, which is what makes this the boundary between the two: the
 * services' own successful outcomes are already a typed record of exactly what may be disclosed.
 */
function isWireFailure(
  outcome: ConversationWireSuccess | ConversationFailure,
): outcome is ConversationFailure {
  return (outcome as { readonly ok?: unknown }).ok === false;
}

export class ConversationWirePolicy {
  private readonly foundation: ConversationFoundation;
  private readonly store: ConciergeStore;
  private readonly contentGate: WebContentGate;
  private readonly now: () => Date;

  constructor(options: ConversationWirePolicyOptions) {
    this.foundation = options.foundation;
    this.store = options.store;
    this.contentGate = options.contentGate;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * The answer to one captured request.
   *
   * The eight routes are declared by the controller, so a method and target outside them is a
   * programming error here rather than a guess: it is answered as absent, which is what the mount would
   * have said, and nothing is read for it.
   */
  async handle(input: ConversationWireRequestInput): Promise<ConversationWireAnswer> {
    const requestId = input.request.requestId;
    const route = matchConversationRoute(input.method, input.url);
    if (route.kind !== 'operation') {
      return conversationFailureAnswer(
        conversationFailure('not_found', 'conversation_not_found'),
        requestId,
      );
    }
    try {
      return await this.decide(route, input, requestId);
    } catch {
      // A dependency that failed is answered, never propagated: no stack, message, identifier or
      // upstream code reaches the caller, and the envelope stays one bounded 503.
      return conversationTemporaryAnswer(requestId);
    }
  }

  private async decide(
    route: ConversationOperationRoute,
    input: ConversationWireRequestInput,
    requestId: string,
  ): Promise<ConversationWireAnswer> {
    const headers: WireHeadersForService = {
      authorization: input.headers.authorization,
      subject: input.headers.subject,
      idempotencyKey: input.headers.idempotencyKey,
    };

    // Credential, route scope and subject, in the spec's order and through the existing authenticator.
    const authenticated = await this.foundation.authenticator.authenticate(
      { authorization: headers.authorization, subject: headers.subject },
      route.scopeOperation,
    );
    if (!authenticated.ok) return conversationFailureAnswer(authenticated, requestId);

    // Path identifier syntax, before any row is read for it.
    const pathRefusal = validateConversationPathIdentifiers(route);
    if (pathRefusal !== null) return conversationFailureAnswer(pathRefusal, requestId);

    // The budget, then ownership.
    const owned = await this.spendAndOwn(route, authenticated.request);
    if (!owned.ok) return conversationFailureAnswer(owned.failure, requestId);

    // Coding, media, size, syntax and query: only now, and only on the captured bytes.
    const shaped = this.shape(route, input);
    if (shaped.kind === 'refused') {
      return await this.auditedRefusal(
        shaped.failure,
        owned.scope,
        input,
        requestId,
        shapeRefusalReason(shaped.failure),
      );
    }

    const outcome = await this.dispatch(route, headers, shaped.body, shaped.query);
    if (outcome === null) {
      // A conversation whose case this composition has no authority to prove answers the contract's
      // lock answer: it is not a state, not a page and not a receipt.
      return conversationFailureAnswer(
        conversationFailure('verification_required', 'case_unproven'),
        requestId,
      );
    }
    if (isWireFailure(outcome)) {
      const reason = domainRefusalReason(route, outcome);
      if (reason === undefined) return conversationFailureAnswer(outcome, requestId);
      return await this.auditedRefusal(outcome, owned.scope, input, requestId, reason);
    }
    return conversationSuccessAnswer(outcome, requestId);
  }

  /**
   * The grant, the budget, then ownership, in one transaction.
   *
   * Every step is decided on rows this store reads under its own locks, so the answer cannot be
   * assembled from a snapshot an earlier transaction took. The exact principal and kid are locked
   * first: a grant that was retired, revoked, expired or narrowed while this call waited keeps its
   * own `401`/`403` precedence, and nothing is spent or dispatched for it. The budget comes next and
   * for every route — it is the one limit that has to hold without a C to scope it, and a 429 has to
   * precede any statement about a conversation's existence. Ownership is resolved only after the
   * budget was granted, on the same locked rows.
   */
  private async spendAndOwn(
    route: ConversationOperationRoute,
    request: AuthorizedConversationRequest,
  ): Promise<OwnershipOutcome> {
    const { access, subjectBindings } = request;
    // The retained digests of the presented subject: one subject is one budget whatever key version
    // authenticated it, so a rotation cannot reset a bucket. They are kept on the scope too, so a
    // later audit re-acquires exactly these aliases instead of a re-derived set.
    const aliases: AliasRef[] = subjectBindings.map(({ keyVersion, subjectHmac }) => ({
      keyVersion,
      subjectHmac,
    }));
    return await this.store.transaction(access.companyId, async (tx) => {
      const grant = await tx.intake.lockGrant({
        companyId: access.companyId,
        principalId: access.principalId,
        endpoint: access.endpoint,
        kidId: access.kidId,
      });
      if (grant.kind === 'credential_not_found') {
        return {
          ok: false as const,
          failure: conversationFailure('invalid_credential', 'unknown_kid'),
        };
      }
      // The instant is sampled with the rows locked and reused for every decision below, so a grant,
      // a scope or a retention window that ended while this call waited is judged on what the locks
      // returned.
      const at = this.now();
      const refusedGrant = lockedGrantFailure(route, grant.principal, grant.kid, at);
      if (refusedGrant !== null) return { ok: false as const, failure: refusedGrant };

      const budget = await tx.conversationHttp.consumeBudget({
        companyId: access.companyId,
        principalId: access.principalId,
        endpoint: access.endpoint,
        group: budgetGroup(route.operation),
        subjectDigests: aliases.map((alias) => alias.subjectHmac),
      });

      if (budget.kind === 'principal_unavailable') {
        // An absent or retired grant is a credential answer, not a full bucket: no wait turns it into
        // room, so it never becomes a 429.
        return {
          ok: false as const,
          failure: conversationFailure('invalid_credential', 'principal_retired'),
        };
      }
      if (budget.kind === 'limited') {
        return {
          ok: false as const,
          failure: conversationFailure('rate_limited', 'rate_limited', {
            retryAfterSeconds: budget.retryAfterSeconds,
          }),
        };
      }

      const conversationId = route.identifiers.conversationId;
      if (conversationId === null) {
        // The start route: principal, endpoint and subject are the whole audited scope. Nothing is
        // created here and no case is named.
        return {
          ok: true as const,
          scope: {
            companyId: access.companyId,
            principalId: access.principalId,
            endpoint: access.endpoint,
            kidId: access.kidId,
            auditSessionId: `${PRINCIPAL_AUDIT_SCOPE_PREFIX}${access.principalId}`,
            conversationId: null,
            caseId: null,
            route,
            aliases,
          },
        };
      }

      const locked = await tx.intake.lockAccess({
        companyId: access.companyId,
        principalId: access.principalId,
        endpoint: access.endpoint,
        kidId: access.kidId,
        conversationId,
        aliases,
      });
      if (locked.kind === 'credential_not_found') {
        return {
          ok: false as const,
          failure: conversationFailure('invalid_credential', 'unknown_kid'),
        };
      }
      if (locked.kind !== 'locked') {
        // An absent owner, an absent conversation and an unowned one are one answer: this principal
        // has no such resource, and nothing is created to make one. The grant was already decided
        // above on the rows those locks returned, so no `401`/`403` can be hidden by this `404`.
        return {
          ok: false as const,
          failure: conversationFailure('not_found', 'conversation_not_found'),
        };
      }
      // The instant is sampled once more now that the owner/Conversation lock has been waited for,
      // and the grant is decided again on the rows that lock returned: a principal or a kid that
      // expired while this call queued behind the conversation keeps its own `401`, and a
      // conversation that retired meanwhile is absent. The grant decided above, before the budget
      // was spent, stays exactly as it was.
      const lockedAt = this.now();
      const refusedLockedGrant = lockedGrantFailure(route, locked.principal, locked.kid, lockedAt);
      if (refusedLockedGrant !== null) {
        return { ok: false as const, failure: refusedLockedGrant };
      }
      const refusedConversation = lockedConversationRefusal(locked.conversation, lockedAt);
      if (refusedConversation !== null) {
        return { ok: false as const, failure: refusedConversation };
      }

      return {
        ok: true as const,
        scope: {
          companyId: access.companyId,
          principalId: access.principalId,
          endpoint: access.endpoint,
          kidId: access.kidId,
          auditSessionId: locked.conversation.sessionId,
          conversationId: locked.conversation.conversationId,
          caseId: locked.conversation.caseId,
          route,
          aliases,
        },
      };
    });
  }

  /**
   * The coding, media, size, syntax and query checks, on the captured bytes only.
   *
   * Nothing here reads a value the framework decoded: the entity is the adapter's capture, so a BOM
   * cannot make a body bodyless and a compressed entity is refused by this stage rather than inflated
   * ahead of it. The order inside the stage is the contract's: zero bytes, coding, media type, JSON
   * syntax and DTO shape, then the query.
   */
  private shape(route: ConversationOperationRoute, input: ConversationWireRequestInput): ShapeOutcome {
    const refused = (refusal: ConversationWireRefusal): ShapeOutcome => ({
      kind: 'refused',
      failure: shapeFailure(refusal),
    });
    const { request } = input;

    // The entity's own length decides a bodyless operation, before anything is decoded: three bytes of
    // UTF-8 BOM are not an empty body, and `{}` never is.
    if (route.bodyExpectation === 'none' && request.wireBytes.length !== 0) {
      return refused(conversationWireRefusal('invalid_request', 'body_not_empty'));
    }

    // A name sent twice cannot be read as one value — the reading is null for it — so the repetition
    // itself is refused at this stage rather than one of the values being quietly taken, and an
    // optional header is not accepted by reading the duplicate as absent.
    if (input.headers.repeated.includes('content-encoding')) {
      return refused(conversationWireRefusal('unsupported_media_type', 'content_encoding_unsupported'));
    }
    if (route.bodyExpectation === 'object' && input.headers.repeated.includes('content-type')) {
      return refused(conversationWireRefusal('unsupported_media_type', 'media_type_unsupported'));
    }
    if (input.headers.repeated.includes('idempotency-key')) {
      return refused(startKeyRefusal());
    }

    // A compressed entity is refused here, by the stage that has already established ownership.
    const coding = checkConversationIdentityEncoding(request.contentEncoding);
    if (coding !== null) return refused(coding);

    if (route.bodyExpectation === 'object') {
      const media = checkConversationJsonMediaType(request.contentType);
      if (media !== null) return refused(media);
    }

    const parsed = parseConversationWireBody(route.operation, request.wireBytes);
    if (parsed.ok === false) return refused(parsed);

    // The start receipt is the one operation whose key the contract names, and the only one that
    // requires one. Where it appears it has to be the canonical lowercase UUIDv4 the contract states, so
    // a replay's receipt is an identity rather than a caller's string.
    if (route.operation === 'start') {
      if (input.headers.idempotencyKey === null || !isCanonicalUuidV4(input.headers.idempotencyKey)) {
        return refused(startKeyRefusal());
      }
    } else if (
      input.headers.idempotencyKey !== null &&
      !isCanonicalUuidV4(input.headers.idempotencyKey)
    ) {
      return refused(startKeyRefusal());
    }

    if (route.queryExpectation === 'page') {
      const query = parseConversationPageQuery(input.url);
      if (query.ok === false) return refused(query);
      return { kind: 'ok', body: parsed.body, query: query.query };
    }
    const stray = parseConversationNoQuery(input.url);
    if (stray !== null) return refused(stray);
    return { kind: 'ok', body: parsed.body, query: null };
  }

  /**
   * The operation itself, through the service that owns it.
   *
   * Every call re-presents the caller's own headers, so the service authenticates again for its
   * protected effect; none of them receives a value this layer derived, and each keeps its own
   * transaction. `null` is the one outcome that is neither a success nor a failure: a conversation
   * whose case this composition has no authority to prove answers the contract's lock, and nothing it
   * holds is disclosed.
   */
  private async dispatch(
    route: ConversationOperationRoute,
    headers: WireHeadersForService,
    body: ConversationParsedBody,
    query: ConversationMessagePageQuery | null,
  ): Promise<ConversationWireSuccess | ConversationFailure | null> {
    const conversationId = route.identifiers.conversationId as string;
    switch (route.operation) {
      case 'start': {
        const outcome = await this.foundation.start.start({
          authorization: headers.authorization,
          subject: headers.subject,
          idempotencyKey: headers.idempotencyKey,
        });
        return outcome.ok ? { operation: 'start', started: outcome } : outcome;
      }
      case 'send': {
        // The shape stage accepted this route's body as the send shape or refused it; a different
        // shape here is a programming error, answered by `handle` as the bounded 503 it is.
        if (body.shape !== 'send') throw new TypeError('a send dispatch needs the send shape');
        const outcome = await this.foundation.send.send({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
          clientMessageId: body.clientMessageId,
          text: body.text,
        });
        return outcome.ok ? { operation: 'send', accepted: outcome } : outcome;
      }
      case 'send_retry': {
        const outcome = await this.foundation.send.retry({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
          clientMessageId: route.identifiers.clientMessageId as string,
        });
        return outcome.ok ? { operation: 'send_retry', accepted: outcome } : outcome;
      }
      case 'read': {
        const outcome = await this.foundation.read.readState({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
        });
        if (outcome.ok === false) return outcome;
        if (outcome.kind !== 'state') return null;
        return { operation: 'read', state: outcome };
      }
      case 'read_messages': {
        const outcome = await this.foundation.read.readMessages({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
          // An omitted limit stays omitted: a first page takes the service's default and a
          // continuation inherits the size its cursor carries.
          limit: query === null ? null : query.limit,
          cursor: query === null ? null : query.cursor,
        });
        if (outcome.ok === false) return outcome;
        if (outcome.kind !== 'page') return null;
        return { operation: 'read_messages', page: outcome };
      }
      case 'verify': {
        const proof = this.foundation.proof;
        if (proof === null) return missingServiceFailure();
        if (body.shape !== 'verification') {
          throw new TypeError('a verification dispatch needs the verification shape');
        }
        const outcome = await proof.submit({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
          // H and S arrive in the body on this route; the path carries neither.
          challengeAlias: body.challengeId,
          submissionId: body.submissionId,
          proof: body.code,
        });
        return outcome.ok ? { operation: 'verify', verdict: outcome } : outcome;
      }
      case 'verify_retry': {
        const proof = this.foundation.proof;
        if (proof === null) return missingServiceFailure();
        const outcome = await proof.retry({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
          // H and S are path identifiers on this route, and it carries no body at all.
          challengeAlias: route.identifiers.challengeAlias as string,
          submissionId: route.identifiers.submissionId as string,
        });
        return outcome.ok ? { operation: 'verify_retry', verdict: outcome } : outcome;
      }
      case 'handoff': {
        const handoff = this.foundation.handoff;
        if (handoff === null) return missingServiceFailure();
        const outcome = await handoff.requestHandoff({
          authorization: headers.authorization,
          subject: headers.subject,
          conversationId,
        });
        return outcome.ok ? { operation: 'handoff', handoff: outcome } : outcome;
      }
    }
  }

  /**
   * One owned refusal, audited by opaque reference before it is answered.
   *
   * The decision names the tenant and the conversation's own session — or, for a start, the
   * principal-derived scope — and the request id as its opaque reference. No value, cursor, code,
   * identifier or reason from the request travels into it. A ledger that cannot record the decision
   * turns the answer into a 503, because a refusal without an audit is not one this surface may give.
   *
   * Every refusal is written under ownership acquired *here*, whether it came from the shape stage or
   * from a service: this transaction locks the grant — and the conversation, when the route has one —
   * re-checks the credential, the route's scopes and the retention window against the rows it locked,
   * and names the session and case those rows carry. Nothing about the earlier snapshot is trusted,
   * and the shared budget is not spent a second time: this step reads and writes the ledger only. A
   * refusal that is no longer owned is answered as the current rows say and is not recorded at all,
   * because an audit of a resource this caller no longer owns would be a decision about traffic this
   * surface must not speak for.
   */
  private async auditedRefusal(
    failure: ConversationFailure,
    scope: OwnedScope,
    input: ConversationWireRequestInput,
    requestId: string,
    reason: GuardReasonCode,
  ): Promise<ConversationWireAnswer> {
    let recorded: AuditOutcome;
    try {
      recorded = await this.store.transaction(scope.companyId, async (tx) => {
        const current = await this.currentOwnership(tx, scope);
        if (current.kind === 'refused') return current;
        const written = await this.contentGate.refuseInboundWithin(tx.guard, {
          companyId: current.scope.companyId,
          sessionId: current.scope.auditSessionId,
          submissionRef: requestId,
          reason,
          receivedAt: utcIso(input.request.receivedAt),
          ...(current.scope.caseId === null ? {} : { caseId: current.scope.caseId }),
        });
        return written === 'recorded' ? { kind: 'recorded' as const } : { kind: 'unavailable' as const };
      });
    } catch {
      return conversationTemporaryAnswer(requestId);
    }
    if (recorded.kind === 'refused') return conversationFailureAnswer(recorded.failure, requestId);
    if (recorded.kind !== 'recorded') return conversationTemporaryAnswer(requestId);
    return conversationFailureAnswer(failure, requestId);
  }

  /**
   * The ownership a refusal must still have to be audited, re-acquired in the audit transaction.
   *
   * The whole re-check is decided on the rows this transaction locked: the credential's kid and
   * principal, the grant's expiry, revocation and scopes, the conversation's lifetime and its current
   * session and case. A start has no conversation to lock, so the exact principal and kid grant is
   * locked and decided on its own and the principal-derived scope is the one its audit names — the
   * start service's own serializable transaction still decides its tuple again for the operation.
   */
  private async currentOwnership(
    tx: ConciergeTransactionScope,
    scope: OwnedScope,
  ): Promise<
    { readonly kind: 'owned'; readonly scope: OwnedScope } | { readonly kind: 'refused'; readonly failure: ConversationFailure }
  > {
    const locked = await tx.intake.lockGrant({
      companyId: scope.companyId,
      principalId: scope.principalId,
      endpoint: scope.endpoint,
      kidId: scope.kidId,
    });
    if (locked.kind === 'credential_not_found') {
      return { kind: 'refused', failure: conversationFailure('invalid_credential', 'unknown_kid') };
    }
    // The instant is sampled with these locks in hand, so a grant, a scope or a lifetime that ended
    // while the service transaction ran is judged on what the locks returned.
    const at = this.now();
    const refusedGrant = lockedGrantFailure(scope.route, locked.principal, locked.kid, at);
    if (refusedGrant !== null) return { kind: 'refused', failure: refusedGrant };
    if (scope.conversationId === null) return { kind: 'owned', scope };

    const conversation = await tx.intake.lockAccess({
      companyId: scope.companyId,
      principalId: scope.principalId,
      endpoint: scope.endpoint,
      kidId: scope.kidId,
      conversationId: scope.conversationId,
      aliases: scope.aliases,
    });
    if (conversation.kind === 'credential_not_found') {
      return { kind: 'refused', failure: conversationFailure('invalid_credential', 'unknown_kid') };
    }
    if (conversation.kind !== 'locked') {
      return { kind: 'refused', failure: conversationFailure('not_found', 'conversation_not_found') };
    }
    // The owner/Conversation lock has been waited for, so the instant is sampled again with it in
    // hand: a principal or kid that expired meanwhile keeps its `401`, and a conversation that
    // retired meanwhile answers `404` instead of being audited.
    const lockedAt = this.now();
    const refusedLockedGrant = lockedGrantFailure(
      scope.route,
      conversation.principal,
      conversation.kid,
      lockedAt,
    );
    if (refusedLockedGrant !== null) return { kind: 'refused', failure: refusedLockedGrant };
    const refusedConversation = lockedConversationRefusal(conversation.conversation, lockedAt);
    if (refusedConversation !== null) return { kind: 'refused', failure: refusedConversation };

    return {
      kind: 'owned',
      scope: {
        ...scope,
        auditSessionId: conversation.conversation.sessionId,
        caseId: conversation.conversation.caseId,
      },
    };
  }
}
