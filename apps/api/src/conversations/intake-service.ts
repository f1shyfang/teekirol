import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  isConciergePersistenceError,
  Prisma,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type IntakeConversation,
  type IntakeKid,
  type IntakePrincipal,
  type IntakeReceipt,
} from '@teekirol/db';
import {
  assertUsableFingerprintKey,
  containsConfiguredProof,
  scanContent,
  type GuardFingerprintKey,
} from '@teekirol/guardrails';
import { webChatMessageId } from '@teekirol/integrations';
import { CODE_CEILINGS, type GuardReasonCode } from '@teekirol/shared-types';

import type { WebContentGate } from '../guardrails/content-gate.js';
import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
import type { ConversationBearerCredential } from './credential.js';
import { isCanonicalUuidV4 } from './identifiers.js';
import type { SubjectBinding } from './keyring.js';
import {
  conversationFailure,
  utcIso,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';
import { intersectScopes } from './scopes.js';

/**
 * The atomic intake of one API message.
 *
 * A send authenticates the credential, locks the conversation the subject owner holds, and then
 * decides the submission in the spec's order inside one transaction: the locked scope and clock,
 * the body, the proof check, the replay of an existing message id, the single unresolved turn, the
 * content gate and the reservation. Nothing may pre-empt that order, so a malformed message id
 * cannot answer `400` for a request that is really unauthenticated, and a refused submission cannot
 * spend an identity the caller resubmits.
 *
 * The same scoped `(C, M)` with the same exact text replays the original receipt, its `acceptedAt`
 * and its message id; a receipt is a tombstone, so a replay is a read. A different body for one `M`
 * is an audited conflict, and a witness this composition cannot verify is a spent key, never a
 * second admission. A proof-bearing body is audited and refused before any witness exists, so a
 * customer's code is never bound by a keyed digest of its own bytes.
 *
 * The locked grant is decided on the rows the lock read — for the `404`s it can return as well as
 * for a locked conversation — and once more with a fresh clock read after the gate wrote its own
 * decisions and immediately before the reservation, so a call that waited cannot commit a receipt
 * for a grant that expired or a conversation that retired meanwhile. Only a serialization race
 * re-runs the whole attempt, and only within a bounded number of attempts.
 *
 * The guard decision, its sanitized checkpoint, the restricted witness, the receipt and the sole
 * turn commit together, so a crash leaves no half-admitted message id behind. Nothing private
 * leaves the transaction: the outcome carries only the receipt.
 */

/** The witness domain: a digest of one delivery's exact text, not a content fingerprint. */
const WITNESS_DOMAIN = 'teekirol.conversations.intake-witness.v1';
const WITNESS_HEX = /^[a-f0-9]{64}$/;
/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;
/**
 * How many times one send may run whole.
 *
 * Only a genuine serialization or unique race re-runs the attempt, and a retry re-authenticates,
 * re-locks and re-reads the clock, so nothing is resumed from a transaction PostgreSQL aborted.
 * Every other answer — a refusal included — is final for the call.
 */
const DEFAULT_RETRY_LIMIT = 3;
const MIN_RETRY_LIMIT = 1;
const MAX_RETRY_LIMIT = 5;
/** The stored member a send needs, evaluated on the scopes the locked rows actually grant. */
const SEND_SCOPE = 'conversations_send' as const;
/** The guard refusals that name an unusable request rather than refused content. */
const SHAPE_REFUSALS: readonly string[] = [
  'empty_text',
  'invalid_request_shape',
  'malformed_unicode',
  'unsupported_encoding',
];

export interface ConversationSendRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id, a canonical lowercase UUIDv4. */
  readonly conversationId: string;
  /** M: the client message id, a canonical lowercase UUIDv4. */
  readonly clientMessageId: string;
  /** The text exactly as submitted: measured, witnessed and admitted without normalisation. */
  readonly text: string;
}

/** The 202 receipt, exactly as the wire contract states it. */
export interface ConversationReceiptWire {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly acceptedAt: string;
  readonly status: 'accepted';
}

export interface ConversationAcceptedOutcome {
  readonly ok: true;
  /** The internal outcome status: the HTTP adapter answers 202 with `receipt` as its body. */
  readonly status: 202;
  readonly receipt: ConversationReceiptWire;
}

export type ConversationSendOutcome = ConversationAcceptedOutcome | ConversationFailure;

export interface ConversationSendServiceOptions {
  readonly store: ConciergeStore;
  readonly authenticator: ConversationAuthenticator;
  readonly contentGate: WebContentGate;
  /** The version new admissions witness under; its version is stored on every receipt. */
  readonly witnessKey: GuardFingerprintKey;
  /** Versions a retained receipt may still be compared under, after a rotation. */
  readonly retainedWitnessKeys?: readonly GuardFingerprintKey[];
  /** Exact synthetic proof values that must never be witnessed or admitted. */
  readonly configuredProofs?: readonly string[];
  /** Attempts one send may take, 1–5. Nothing is retried beyond this bound. */
  readonly retryLimit?: number;
  /** The injected server clock: callers never supply an instant. */
  readonly now?: () => Date;
}

interface SendInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly text: string;
}

/**
 * One attempt's result: settled answers the caller, retry hands the delivery back to the bounded
 * loop above it, which re-authorizes and re-locks from scratch.
 */
type AttemptResult =
  | { readonly kind: 'settled'; readonly outcome: ConversationSendOutcome }
  | { readonly kind: 'retry' };

/** The scope one audited refusal is named by: a usable delivery id, or an opaque reference. */
interface RefusalScope {
  readonly clientMessageId?: string;
  readonly submissionRef?: string;
}

/** What a stored witness says about the body in hand. */
type WitnessCheck = 'equal' | 'different' | 'unavailable';

export class ConversationSendService {
  private readonly store: ConciergeStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly gate: WebContentGate;
  private readonly witnessKey: GuardFingerprintKey;
  private readonly witnessKeys: ReadonlyMap<string, GuardFingerprintKey>;
  private readonly proofs: readonly string[];
  private readonly retryLimit: number;
  private readonly now: () => Date;

  constructor(options: ConversationSendServiceOptions) {
    assertUsableFingerprintKey(options.witnessKey);
    const retryLimit = options.retryLimit ?? DEFAULT_RETRY_LIMIT;
    if (
      !Number.isInteger(retryLimit) ||
      retryLimit < MIN_RETRY_LIMIT ||
      retryLimit > MAX_RETRY_LIMIT
    ) {
      throw new TypeError(
        `the send retry limit must be an integer between ${MIN_RETRY_LIMIT} and ${MAX_RETRY_LIMIT}`,
      );
    }
    const keys = new Map<string, GuardFingerprintKey>([
      [options.witnessKey.keyVersion, options.witnessKey],
    ]);
    for (const key of options.retainedWitnessKeys ?? []) {
      assertUsableFingerprintKey(key);
      // A version decides which key verified a retained receipt, so two keys for one version
      // would make that decision depend on ring order.
      if (keys.has(key.keyVersion)) throw new TypeError('a witness key version is declared twice');
      keys.set(key.keyVersion, key);
    }
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.gate = options.contentGate;
    this.witnessKey = options.witnessKey;
    this.witnessKeys = keys;
    this.proofs = options.configuredProofs ?? [];
    this.retryLimit = retryLimit;
    this.now = options.now ?? (() => new Date());
  }

  async send(request: ConversationSendRequest): Promise<ConversationSendOutcome> {
    // Syntactic credential refusal first: the cheapest check and the one the whole processing
    // order hangs off. Everything else is decided per attempt, because a retry must re-authorize.
    const parsed = this.authenticator.parseAuthorization(request.authorization);
    if (!parsed.ok) return conversationFailure('invalid_credential', parsed.reason);

    for (let attempt = 1; attempt <= this.retryLimit; attempt += 1) {
      const result = await this.attempt(parsed.credential, request);
      if (result.kind === 'settled') return result.outcome;
    }
    // A delivery that lost every attempt to a race is answered retryably, never unbounded.
    return temporarilyUnavailable('serialization_conflict');
  }

  /**
   * One whole authentication and send, in the spec's order: credential, route scope, subject and
   * path identifier, then the locked conversation and its body. The authentication is repeated
   * whole, so a later bounded retry above this method re-authorizes instead of resuming it.
   */
  private async attempt(
    credential: ConversationBearerCredential,
    request: ConversationSendRequest,
  ): Promise<AttemptResult> {
    const authenticated = await this.authenticator.authenticateCredential(credential);
    if (!authenticated.ok) return settled(authenticated);
    const { access } = authenticated;
    const scopeFailure = this.authenticator.authorizeOperation(access, 'send');
    if (scopeFailure !== null) return settled(scopeFailure);
    const bound = this.authenticator.bindSubject(request.subject, access);
    if (!bound.ok) return settled(bound);
    // C is judged before anything is locked, so a malformed path cannot mask the answer the
    // conversation itself would give, and no row is read for it.
    if (!isCanonicalUuidV4(request.conversationId)) {
      return settled(conversationFailure('invalid_request', 'malformed_conversation_id'));
    }

    const input: SendInput = { ...request, access, subjectBindings: bound.subjectBindings };
    try {
      return settled(await this.store.transaction(access.companyId, (tx) => this.runSend(tx, input)));
    } catch (error) {
      // A genuine race re-runs the whole attempt: two writers of one unique row, a transaction
      // PostgreSQL aborted, or a reservation that found the receipt another writer committed.
      // Nothing else is replayed.
      if (isSerializationConflict(error)) return { kind: 'retry' };
      // The lock's own authority answer. The transaction is already rolled back, so the refusal
      // leaves no receipt, no checkpoint and no refusal record behind.
      if (error instanceof IntakeRollbackError) return settled(error.outcome);
      if (error instanceof IntakeUnavailableError) {
        return settled(temporarilyUnavailable(error.reason));
      }
      // One subject whose retained aliases name two owners is a crossed write, refused rather
      // than resolved by picking one.
      if (isConciergePersistenceError(error) && error.code === 'conflict') {
        return settled(temporarilyUnavailable('subject_alias_conflict'));
      }
      // Anything else came out of the transaction boundary itself: one bounded typed 503 with one
      // Retry-After, never a raw error, message or identifier.
      return settled(temporarilyUnavailable('persistence_unavailable'));
    }
  }

  private async runSend(
    tx: ConciergeTransactionScope,
    input: SendInput,
  ): Promise<ConversationSendOutcome> {
    const { access } = input;
    const locked = await tx.intake.lockAccess({
      companyId: access.companyId,
      principalId: access.principalId,
      endpoint: access.endpoint,
      kidId: access.kidId,
      conversationId: input.conversationId,
      aliases: input.subjectBindings.map(({ keyVersion, subjectHmac }) => ({ keyVersion, subjectHmac })),
    });
    if (locked.kind === 'credential_not_found') {
      return conversationFailure('invalid_credential', 'unknown_kid');
    }

    // The clock is read with the locked rows in hand, so grant, scope and retention are judged
    // against the database's current state rather than the pre-lock read. The grant is decided
    // first and covers every outcome the lock can return: a credential that expired, was revoked
    // or lost the send scope while this call waited for the lock keeps its own `401`/`403`
    // precedence over the `404` an absent owner or conversation would otherwise answer.
    const at = this.now();
    const refusedGrant = grantRefusal(locked.principal, locked.kid, at);
    if (refusedGrant !== null) return refusedGrant;
    // An absent owner and an absent, retired or unowned conversation are one answer: this
    // principal has no such resource, and nothing is created to make one.
    if (locked.kind !== 'locked') return conversationFailure('not_found', 'conversation_not_found');

    const { principal, kid, conversation } = locked;
    // Past its retention deadline the conversation keeps its receipt tombstones but admits and
    // replays nothing.
    const refusedConversation = conversationRefusal(conversation, at);
    if (refusedConversation !== null) return refusedConversation;

    if (!isCanonicalUuidV4(input.clientMessageId)) {
      // An owned but unusable message id is still an owned refusal, so it leaves a durable typed
      // decision. It is named by a server-generated opaque reference rather than by the malformed
      // value, so nothing the caller submitted ever becomes part of a decision identity.
      await this.auditRefusal(
        tx,
        conversation,
        { submissionRef: randomUUID() },
        'invalid_request_shape',
        at,
      );
      return conversationFailure('invalid_request', 'malformed_client_message_id');
    }
    const refusalScope: RefusalScope = { clientMessageId: input.clientMessageId };

    // The complete body is measured before any trim and against an inclusive ceiling, so a padded
    // submission is refused on its real size and a whitespace-only oversized one is a `413`, never
    // an empty-text `400`. An oversized body commits its typed size decision and nothing else:
    // no receipt, no checkpoint and no turn.
    const text = input.text;
    if (typeof text !== 'string') {
      await this.auditRefusal(tx, conversation, refusalScope, 'invalid_request_shape', at);
      return conversationFailure('invalid_request', 'content_refused');
    }
    if (text.length > CODE_CEILINGS.messageBodyCodeUnits) {
      await this.auditRefusal(tx, conversation, refusalScope, 'body_too_large', at);
      return conversationFailure('payload_too_large', 'text_too_large');
    }
    if (text.trim().length === 0) {
      await this.auditRefusal(tx, conversation, refusalScope, 'empty_text', at);
      return conversationFailure('invalid_request', 'content_refused');
    }

    // A proof is decided before any witness exists — for a new message id and for an existing one
    // alike — so a code the customer typed into free text is refused and audited and never bound
    // by a keyed digest of its own bytes. The configured value is checked first, then the labelled
    // detector, and a scan that could not collect every match is refused as if it had found one.
    const proof = proofRefusal(text, this.proofs);
    if (proof !== null) {
      await this.auditRefusal(tx, conversation, refusalScope, proof, at);
      return conversationFailure('content_refused', 'content_refused');
    }

    // An existing message id is answered from its own row before a new message is refused for the
    // occupied turn, and before anything is admitted for it.
    const delivery = {
      companyId: access.companyId,
      principalId: access.principalId,
      conversationId: conversation.conversationId,
      clientMessageId: input.clientMessageId,
    };
    const existing = await tx.intake.readReceipt(delivery);
    if (existing !== null) return this.replay(tx, conversation, existing, input, at);

    if ((await tx.intake.readOccupiedTurn(delivery)) !== null) {
      // The conversation's single unresolved turn is another message's. Nothing is consumed for
      // this one, so its message id stays available once the turn is free.
      await this.auditRefusal(tx, conversation, refusalScope, 'turn_pending', at);
      return conversationFailure('turn_pending', 'turn_occupied');
    }

    const verdict = await this.gate.admitInboundWithin(tx.guard, {
      companyId: access.companyId,
      sessionId: conversation.sessionId,
      address: conversation.address,
      clientMessageId: input.clientMessageId,
      text,
      receivedAt: utcIso(at),
      ...(conversation.caseId === null ? {} : { caseId: conversation.caseId }),
    });
    if (verdict.kind === 'unavailable') throw new IntakeUnavailableError('guard_unavailable');
    if (verdict.kind === 'refused') return refusalFailure(verdict.reason.code);
    const checkpointId = verdict.checkpointId;
    // Only the recorded decision may admit, and only with the checkpoint it wrote in this same
    // transaction: an admission without one is a fault, not a reason to write a bare receipt.
    if (checkpointId === undefined) throw new IntakeUnavailableError('guard_unavailable');

    // The clock is read once more, after the guard's own decisions were written and immediately
    // before the reservation: a send paused while the guard ran must not commit a receipt under a
    // grant that expired meanwhile, nor for a conversation that retired. Throwing rolls the whole
    // intake back — the guard's decisions included — so neither answer leaves a write behind.
    const reserveAt = this.now();
    const late =
      grantRefusal(principal, kid, reserveAt) ?? conversationRefusal(conversation, reserveAt);
    if (late !== null) throw new IntakeRollbackError(late);

    const reserved = await tx.intake.reserveAccepted({
      ...delivery,
      admittingKidId: access.kidId,
      checkpointId,
      decisionId: verdict.decisionId,
      messageId: webChatMessageId({
        companyId: access.companyId,
        address: conversation.address,
        clientMessageId: input.clientMessageId,
      }),
      witness: {
        digest: this.witness(input, this.witnessKey).toString('hex'),
        keyVersion: this.witnessKey.keyVersion,
      },
    });
    // This transaction holds the conversation row, so neither a recorded key nor an occupied turn
    // can appear underneath it: either one is a crossed state that must roll this admission back
    // rather than answer from a row another writer left.
    if (reserved.kind === 'occupied') throw new IntakeUnavailableError('turn_occupied');
    if (reserved.kind === 'recorded') throw new IntakeUnavailableError('serialization_conflict');
    if (reserved.kind === 'not_open') throw new IntakeUnavailableError('persistence_unavailable');
    return accepted(reserved.receipt);
  }

  /**
   * The answer for a message id this conversation already holds. Equal exact text replays the
   * original receipt, different text is an audited conflict, and a witness this composition cannot
   * verify — absent, spent, expired or written under key material it no longer holds — is a spent
   * key. A negative tombstone carries no admission, so it can only answer that no content exists.
   */
  private async replay(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    existing: IntakeReceipt,
    input: SendInput,
    at: Date,
  ): Promise<ConversationSendOutcome> {
    if (existing.state === 'negative') {
      return conversationFailure('intake_not_committed', 'intake_not_committed');
    }
    const check = existing.state === 'accepted' ? this.compare(existing, input, at) : 'unavailable';
    if (check === 'unavailable') {
      return conversationFailure('replay_unavailable', 'witness_unavailable');
    }
    if (check === 'different') {
      await this.auditRefusal(
        tx,
        conversation,
        { clientMessageId: input.clientMessageId },
        'replay_conflict',
        at,
      );
      return conversationFailure('message_conflict', 'text_conflict');
    }
    return accepted(existing);
  }

  /**
   * Compare the body in hand with the receipt's restricted witness, in constant time. The receipt
   * names the key version that wrote its digest, so a rotation keeps old receipts comparable, and a
   * version this composition does not hold is a key it cannot verify rather than a mismatch it may
   * overwrite. The witness lives exactly as long as the replay access it proves.
   */
  private compare(existing: IntakeReceipt, input: SendInput, at: Date): WitnessCheck {
    const { witnessDigest, witnessKeyVersion, witnessExpiresAt, replayExpiresAt } = existing;
    if (witnessDigest === null || witnessKeyVersion === null) return 'unavailable';
    if (!WITNESS_HEX.test(witnessDigest)) return 'unavailable';
    if (witnessExpiresAt === null || witnessExpiresAt.getTime() <= at.getTime()) return 'unavailable';
    if (replayExpiresAt === null || replayExpiresAt.getTime() <= at.getTime()) return 'unavailable';
    const key = this.witnessKeys.get(witnessKeyVersion);
    if (key === undefined) return 'unavailable';
    return timingSafeEqual(Buffer.from(witnessDigest, 'hex'), this.witness(input, key))
      ? 'equal'
      : 'different';
  }

  /**
   * The stable keyed digest of one delivery's exact text.
   *
   * The domain, the scoped delivery and `JSON.stringify(text)` are the only inputs. The
   * serialisation keeps every UTF-16 code unit distinct — a lone surrogate is escaped, not
   * replaced — so two bodies that differ anywhere in their code units never share a digest.
   */
  private witness(input: SendInput, key: GuardFingerprintKey): Buffer {
    const parts = [
      WITNESS_DOMAIN,
      input.access.companyId,
      input.access.principalId,
      input.conversationId,
      input.clientMessageId,
      JSON.stringify(input.text),
    ];
    const hmac = createHmac('sha256', key.secret);
    for (const part of parts) {
      hmac.update(part, 'utf8');
      hmac.update('\u0000', 'utf8');
    }
    return hmac.digest();
  }

  /**
   * Record one typed refusal beside the work it refuses, through the caller's own guard scope, so
   * it commits or rolls back with this intake. The refusal is named by the delivery's message id
   * when there is a usable one, and by an opaque reference otherwise, so no rejected value ever
   * becomes part of a decision identity. A ledger that cannot record it throws: the caller is
   * answered retryably rather than refused without an audit.
   */
  private async auditRefusal(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    scope: RefusalScope,
    reason: GuardReasonCode,
    at: Date,
  ): Promise<void> {
    const recorded = await this.gate.refuseInboundWithin(tx.guard, {
      companyId: conversation.companyId,
      sessionId: conversation.sessionId,
      ...(scope.clientMessageId === undefined ? {} : { clientMessageId: scope.clientMessageId }),
      ...(scope.submissionRef === undefined ? {} : { submissionRef: scope.submissionRef }),
      reason,
      receivedAt: utcIso(at),
      ...(conversation.caseId === null ? {} : { caseId: conversation.caseId }),
    });
    if (recorded !== 'recorded') throw new IntakeUnavailableError('guard_unavailable');
  }
}

/**
 * The refusal a credential under lock still has to answer before its resource does.
 *
 * A retired principal, a revoked or expired kid and a lost send scope are decided on the rows the
 * lock read, so a `404` or a `400` can never mask a `401` or a `403`. Effective scopes are
 * recomputed here: the pre-transaction set is only a filter, never the authorization for this
 * admission.
 */
function grantRefusal(
  principal: IntakePrincipal,
  kid: IntakeKid,
  at: Date,
): ConversationFailure | null {
  if (principal.retiredAt !== null) {
    return conversationFailure('invalid_credential', 'principal_retired');
  }
  if (kid.revokedAt !== null) return conversationFailure('invalid_credential', 'kid_revoked');
  if (kid.expiresAt !== null && kid.expiresAt.getTime() <= at.getTime()) {
    return conversationFailure('invalid_credential', 'kid_expired');
  }
  if (!intersectScopes(principal.scopeCeiling, kid.scopes).includes(SEND_SCOPE)) {
    return conversationFailure('insufficient_scope', 'missing_scope');
  }
  return null;
}

/** A conversation past its retention deadline admits and replays nothing. */
function conversationRefusal(
  conversation: IntakeConversation,
  at: Date,
): ConversationFailure | null {
  if (conversation.retiredAt !== null || conversation.retireAt.getTime() <= at.getTime()) {
    return conversationFailure('not_found', 'conversation_not_found');
  }
  return null;
}

/** The receipt outcome, built only from an admitted receipt of this exact delivery. */
function accepted(receipt: IntakeReceipt): ConversationAcceptedOutcome {
  const { messageId, acceptedAt } = receipt;
  if (messageId === null || acceptedAt === null) {
    throw new IntakeUnavailableError('persistence_unavailable');
  }
  return {
    ok: true,
    status: 202,
    receipt: {
      conversationId: receipt.conversationId,
      clientMessageId: receipt.clientMessageId,
      messageId,
      acceptedAt: utcIso(acceptedAt),
      status: 'accepted',
    },
  };
}

/**
 * The proof refusal a submission carries, or `null` when it carries none.
 *
 * A configured synthetic value and a labelled verification secret are one detection: the value is
 * never returned, and the caller learns only that a proof is present. A scan that could not
 * collect every match is refused as if it had found one, because a proof it could not report
 * would otherwise reach a witness.
 */
function proofRefusal(
  text: string,
  configuredProofs: readonly string[],
): GuardReasonCode | null {
  if (containsConfiguredProof(text, configuredProofs)) return 'verification_secret';
  const scan = scanContent(text, { configuredProofs });
  if (scan.spans.some((span) => span.detectorClass === 'verification_secret')) {
    return 'verification_secret';
  }
  return scan.saturated ? 'detector_saturated' : null;
}

/**
 * The failure one recorded refusal answers with. The guard's own reason is committed beside the
 * refusal, so this only names the bounded code the caller sees: an oversized body is the size
 * contract, a submission the shape refused is a request error, and every other refusal is content
 * the policy will not admit.
 */
function refusalFailure(reason: string): ConversationFailure {
  if (reason === 'body_too_large') return conversationFailure('payload_too_large', 'text_too_large');
  if (SHAPE_REFUSALS.includes(reason)) {
    return conversationFailure('invalid_request', 'content_refused');
  }
  return conversationFailure('content_refused', 'content_refused');
}

/** The one shape of a temporary refusal: typed, bounded and carrying integer `Retry-After`. */
function temporarilyUnavailable(reason: ConversationFailureReason): ConversationFailure {
  return conversationFailure('temporarily_unavailable', reason, {
    retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
  });
}

/** A genuine race: two transactions wrote the same unique row, or PostgreSQL aborted one. */
function isRetryableRace(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002' || error.code === 'P2034') return true;
    if (error.code === 'P2010') {
      const raw = (error.meta as { code?: string } | null | undefined)?.code;
      return raw === '40001' || raw === '40P01' || raw === '23505';
    }
    return false;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '40001' || code === '40P01' || code === '23505';
}

/**
 * The only failures that re-run the whole attempt: a race PostgreSQL aborted or a duplicate
 * unique row, and a reservation that found the receipt another writer committed under this same
 * lock. Every other failure answers without replaying anything.
 */
function isSerializationConflict(error: unknown): boolean {
  return (
    isRetryableRace(error) ||
    (error instanceof IntakeUnavailableError && error.reason === 'serialization_conflict')
  );
}

/** One settled attempt, as the bounded loop in `send` reads it. */
function settled(outcome: ConversationSendOutcome): AttemptResult {
  return { kind: 'settled', outcome };
}

/**
 * The authority answer taken after the guard ran.
 *
 * It carries the failure the caller sees and is thrown only to roll the whole intake back — the
 * guard's decisions and checkpoint included — so an expired grant or a retired conversation is
 * reported without committing a receipt or a refusal record for it.
 */
class IntakeRollbackError extends Error {
  readonly outcome: ConversationFailure;

  constructor(outcome: ConversationFailure) {
    super(outcome.reason);
    this.name = 'IntakeRollbackError';
    this.outcome = outcome;
  }
}

/** A suspect state that has to roll the whole intake back and answer a typed 503. */
class IntakeUnavailableError extends Error {
  readonly reason: ConversationFailureReason;

  constructor(reason: ConversationFailureReason) {
    super(reason);
    this.name = 'IntakeUnavailableError';
    this.reason = reason;
  }
}
