import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ApiProofContinuation,
  ApiProofScope,
  ApiProofVerdict,
  ConciergeStore,
  ConciergeTransactionScope,
  ContinuationCandidate,
  IntakeConversation,
  IntakeKid,
  IntakePrincipal,
  IntakeReceipt,
  IssuanceIntent,
  OutstandingCompletionCandidate,
} from '@teekirol/db';
import type {
  AuditEvent,
  CaseOriginRecord,
  ServiceCase,
  Verification,
  VerificationStatus,
} from '@teekirol/shared-types';
import { CONTRACT_VERSION } from '@teekirol/shared-types';

import { ConversationAuthenticator } from '../authenticator.js';
import {
  BOOKING_CHANGE_DECLINED_TEXT,
  bookingStatusCopy,
} from '../booking-appointment.js';
import {
  FIXTURE_PROOF_CONNECTOR_ID,
  type FixtureProofCheckCommand,
  type FixtureProofCheckResult,
  type FixtureProofConnector,
  type FixtureProofResultLookup,
  type FixtureProofResultQuery,
} from '../fixture-proof.js';
import { heldReplyMessageId, type HeldReplyDraft, type HeldTurnView } from '../held-reply.js';
import type { ConversationIssuanceService } from '../issuance-service.js';
import {
  ConversationProofService,
  identityVerifiedEventId,
  type ConversationHeldReplySeam,
} from '../proof-service.js';
import {
  COMPANY_A,
  ENDPOINT,
  KID_A,
  PRINCIPAL_A,
  SUBJECT_A,
  bearerToken,
  storedKid,
  testKeyrings,
} from './support.js';

/**
 * The proof path's own decisions, on a faithful in-memory model of the rows it reads and writes.
 *
 * The store, the session lock and the connector are the three seams this service is composed with, so
 * they are the three things this file models — narrowly, and in the order the service uses them. A test
 * here can therefore assert the two things a later edit silently loses: that the bodyless retry asks
 * the provider *outside* every row transaction, under the same session lock, and that no answer, slot,
 * completion, continuation, link or audit is ever written twice for one exact submission.
 */

// ------------------------------------------------------------------------------- fixtures

const CONVERSATION_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const CLIENT_MESSAGE_ID = 'aaaaaaaa-2222-4222-8222-222222222222';
const CASE_ID = 'aaaaaaaa-3333-4333-8333-333333333333';
const VERIFICATION_ID = 'aaaaaaaa-4444-4444-8444-444444444444';
const CHALLENGE_ALIAS = 'aaaaaaaa-5555-4555-8555-555555555555';
const ISSUE_KEY = 'aaaaaaaa-6666-4666-8666-666666666666';
const OWNER_ID = 'aaaaaaaa-7777-4777-8777-777777777777';
const ADDRESS = 'web_chat:fixture-address-0001';
const MESSAGE_ID = 'aaaaaaaa-8888-4888-8888-888888888888';
const SUBMISSION_A = 'bbbbbbbb-1111-4111-8111-111111111111';
const SUBMISSION_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const RESERVATION_A = 'cccccccc-1111-4111-8111-111111111111';
const RESERVATION_B = 'cccccccc-2222-4222-8222-222222222222';
const OTHER_VERIFICATION = 'dddddddd-1111-4111-8111-111111111111';
const HANDLE = 'fxh_synthetic_proof_handle_value_never_printed';
const ANSWER = 'fixture-answer-246813';
const HELD_TEXT = 'I need to move my appointment to Friday.';

const START = new Date('2030-01-01T00:00:00.000Z');
const DEADLINE = new Date('2030-01-01T00:15:00.000Z');

const now = (seconds: number): Date => new Date(START.getTime() + seconds * 1000);

// ------------------------------------------------------------------------------ the world

/** One counted slot, as this model keeps it. */
interface SlotRow {
  readonly submissionId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly reservedAt: Date;
  readonly expiresAt: Date;
  outcome: 'pending' | 'matched' | 'mismatched' | 'unknown';
  completedAt: Date | null;
}

interface CompletionRow {
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly submissionId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly grantedAt: Date;
  state: 'outstanding' | 'completed' | 'retired';
  completedAt: Date | null;
}

interface ContinuationRow {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly queuedAt: Date;
  state: 'queued' | 'completed' | 'retired';
  retiredAt: Date | null;
  completedAt: Date | null;
  /** The persisted schedule: when this row may be attempted, how often it paused, its generation. */
  dueAt: Date | null;
  attemptCount: number;
  scheduleVersion: number;
}

interface LinkRow {
  readonly channel: 'web_chat';
  readonly address: string;
  readonly verificationId: string;
  readonly linkedAt: Date;
}

class World {
  clock = START;
  challengeScoped = false;
  attemptLimit = 2;
  policyAvailable = true;
  intentState: IssuanceIntent['state'] = 'active';
  intentTerminalAt: Date | null = null;
  verificationStatus: VerificationStatus = 'pending';
  attemptsUsed = 0;
  verificationCompletedAt: Date | null = null;
  successfulSubmissionId: string | null = null;
  turnOpen = true;
  receiptLive = true;
  conversationLive = true;
  held = false;
  /** True while the provider can record a check; false is its own typed `ledger_unavailable` answer. */
  providerAvailable = true;
  /** A link another verification already holds for this case's channel, when a test sets one. */
  foreignLink: { readonly verificationId: string } | null = null;
  /**
   * The proof's own policy-limited deadline, apart from the challenge's: the scope a held continuation
   * resumes carries the window it was granted under, and an ordinary clock past it is not a refusal of
   * the receipt the turn arrived on.
   */
  scopeExpiresAt = DEADLINE;
  /** The guard revision in force: what a view is projected under and what a dispatch re-reads. */
  revision = 1;
  /** The guard fences the continuation pass took, so a re-proof can be located before the draft. */
  fences = 0;
  /** The guard's current-revision review of the stored inbound: kept, or withheld as its own decision. */
  reviewWithholds = false;
  /**
   * Where the world moves between the projection and the dispatch check, if it does: the revision in
   * force advances, or the clock passes the proof's own deadline. Both are ordinary drift, applied in the
   * projection's last read, so only a check taken after it can see them.
   */
  movesBeforeDispatch: 'none' | 'revision' | 'deadline' = 'none';
  /** The stored message rows this world holds, keyed by message id. */
  readonly messages = new Map<string, Record<string, unknown>>();
  /** The replies recorded and the transcript members stamped by the publication half. */
  readonly replies: string[] = [];
  readonly stamps: string[] = [];
  /** Every view the model port was handed, and whether it was handed one inside a row transaction. */
  readonly views: HeldTurnView[] = [];
  modelInsideTransaction = false;
  /** Every appointment read a pass made, by the exact scope it was handed. Never a booking selector. */
  readonly appointmentReads: {
    readonly companyId: string;
    readonly caseId: string;
    readonly resourceId: string;
  }[] = [];
  /** The body of every reply the publication half was handed, in the order it saw them. */
  readonly publishedTexts: string[] = [];

  readonly slots: SlotRow[] = [];
  readonly verdicts: { readonly slot: SlotRow; readonly verdict: ApiProofVerdict }[] = [];
  readonly completions: CompletionRow[] = [];
  readonly continuations: ContinuationRow[] = [];
  /** Every schedule move a pass tried to write, landed or refused by its compare-and-set. */
  readonly schedules: {
    readonly conversationId: string;
    readonly clientMessageId: string;
    readonly challengeAlias: string;
    readonly expectedScheduleVersion: number;
    readonly dueAt: Date;
    readonly attemptCount: number;
  }[] = [];
  readonly links: LinkRow[] = [];
  readonly audits: AuditEvent[] = [];
  /** The provider's own typed answers, keyed by correlation. Never a proof, a hash or a handle. */
  readonly observations = new Map<string, { readonly outcome: 'matched' | 'mismatched'; readonly observedAt: Date }>();
  readonly log: string[] = [];
  openTransactions = 0;
  sessionDepth = 0;

  readonly checks: FixtureProofCheckCommand[] = [];
  readonly lookups: FixtureProofResultQuery[] = [];

  constructor(readonly seam?: (world: World) => Promise<void>) {}

  at(): Date {
    return this.clock;
  }

  setClock(at: Date): void {
    this.clock = at;
  }

  verification(): Verification {
    return {
      contractVersion: CONTRACT_VERSION,
      verificationId: VERIFICATION_ID,
      companyId: COMPANY_A,
      caseId: CASE_ID,
      subjectActorId: OWNER_ID,
      workflow: 'update_booking',
      scope: { resourceType: 'booking', resourceId: 'aaaaaaaa-9999-4999-8999-999999999999', actions: ['booking.update'] },
      level: 'challenge',
      status: this.verificationStatus,
      attempts: { used: this.attemptsUsed, limit: this.attemptLimit },
      startedAt: START.toISOString(),
      expiresAt: DEADLINE.toISOString(),
      ...(this.verificationCompletedAt === null
        ? {}
        : { completedAt: this.verificationCompletedAt.toISOString() }),
      secretsRecorded: false,
    } as Verification;
  }

  scope(): ApiProofScope {
    return {
      companyId: COMPANY_A,
      verificationId: VERIFICATION_ID,
      conversationId: CONVERSATION_ID,
      clientMessageId: CLIENT_MESSAGE_ID,
      caseId: CASE_ID,
      challengeAlias: CHALLENGE_ALIAS,
      issueKey: ISSUE_KEY,
      attemptLimit: this.attemptLimit,
      expiresAt: this.scopeExpiresAt,
      recordedAt: START,
    };
  }

  intent(): IssuanceIntent {
    return {
      intentId: 'eeeeeeee-1111-4111-8111-111111111111',
      companyId: COMPANY_A,
      principalId: PRINCIPAL_A,
      conversationId: CONVERSATION_ID,
      clientMessageId: CLIENT_MESSAGE_ID,
      caseId: CASE_ID,
      verificationId: VERIFICATION_ID,
      challengeAlias: CHALLENGE_ALIAS,
      issueKey: ISSUE_KEY,
      settingsRevision: 1,
      attemptLimit: this.attemptLimit,
      resourceType: 'booking',
      resourceId: 'aaaaaaaa-9999-4999-8999-999999999999',
      action: 'booking.update',
      subjectActorId: OWNER_ID,
      contactRef: 'fixture-contact-ref-0001',
      contactKeyVersion: 'fixture.v1',
      connectorId: FIXTURE_PROOF_CONNECTOR_ID,
      state: this.intentState,
      generation: 1,
      contactingAt: START,
      activatedAt: START,
      terminalAt: this.intentTerminalAt,
      promptedAt: START,
      startedAt: START,
      expiresAt: DEADLINE,
      preparedAt: START,
    } as unknown as IssuanceIntent;
  }

  principal(): IntakePrincipal {
    return {
      companyId: COMPANY_A,
      principalId: PRINCIPAL_A,
      endpoint: ENDPOINT,
      scopeCeiling: storedKid().principal.scopeCeiling,
      retiredAt: null,
    };
  }

  kid(): IntakeKid {
    return {
      kidId: KID_A,
      companyId: COMPANY_A,
      principalId: PRINCIPAL_A,
      endpoint: ENDPOINT,
      scopes: storedKid().scopes,
      expiresAt: null,
      revokedAt: null,
    };
  }

  conversation(): IntakeConversation {
    return {
      conversationId: CONVERSATION_ID,
      companyId: COMPANY_A,
      principalId: PRINCIPAL_A,
      ownerId: OWNER_ID,
      sessionId: 'fixture-session-0001',
      address: ADDRESS,
      caseId: CASE_ID,
      admissionCounter: 1n,
      createdAt: START,
      retireAt: new Date(START.getTime() + 30 * 24 * 60 * 60 * 1000),
      retiredAt: this.conversationLive ? null : START,
    };
  }

  receipt(): IntakeReceipt {
    return {
      conversationId: CONVERSATION_ID,
      clientMessageId: CLIENT_MESSAGE_ID,
      companyId: COMPANY_A,
      principalId: PRINCIPAL_A,
      messageId: MESSAGE_ID,
      inboundRef: 'fixture-inbound-ref-0001',
      acceptedAt: START,
      admissionOrdinal: 1n,
      admittingKidId: KID_A,
      eligibleKidId: KID_A,
      witnessDigest: 'fixture-witness-digest',
      witnessKeyVersion: 'v1',
      witnessExpiresAt: new Date(START.getTime() + 60_000),
      checkpointId: 'fixture-checkpoint-0001',
      decisionId: 'fixture-decision-0001',
      state: this.receiptLive ? 'accepted' : 'spent',
      replayExpiresAt: new Date(START.getTime() + 24 * 60 * 60 * 1000),
      disposedAt: null,
    };
  }

  serviceCase(): ServiceCase {
    return {
      caseId: CASE_ID,
      companyId: COMPANY_A,
      status: 'open',
      workflow: 'update_booking',
      owner: { kind: 'automation' },
      request: { details: {} },
      participants: [],
      // The durable links this world's completions wrote: the case read authority is proved on exactly
      // the link of this conversation's own channel and address.
      linkedChannels: this.links.map((link) => ({
        channelAddress: { channel: link.channel, address: link.address },
        linkedAt: link.linkedAt.toISOString(),
        verificationId: link.verificationId,
      })),
    } as unknown as ServiceCase;
  }

  origin(): CaseOriginRecord {
    return {
      companyId: COMPANY_A,
      caseId: CASE_ID,
      origin: 'conversations_v1',
      capability: 'read_and_handoff',
      classification: 'proven',
      writerGeneration: 1,
      classifiedAt: START,
      updatedAt: START,
    } as unknown as CaseOriginRecord;
  }

  slotOf(submissionId: string): SlotRow | undefined {
    return this.slots.find((slot) => slot.submissionId === submissionId);
  }

  verdictOf(submissionId: string): ApiProofVerdict | null {
    return this.verdicts.find((entry) => entry.slot.submissionId === submissionId)?.verdict ?? null;
  }

  completionOf(submissionId: string): CompletionRow | undefined {
    return this.completions.find((row) => row.submissionId === submissionId);
  }

  /** Every write this model performs, so a test can prove a rollback left nothing behind. */
  snapshot(): string {
    return JSON.stringify({
      slots: this.slots,
      verdicts: this.verdicts,
      completions: this.completions,
      continuations: this.continuations,
      schedules: this.schedules,
      links: this.links,
      audits: this.audits,
      status: this.verificationStatus,
      used: this.attemptsUsed,
      completedAt: this.verificationCompletedAt,
      success: this.successfulSubmissionId,
      intent: this.intentState,
      terminalAt: this.intentTerminalAt,
      turn: this.turnOpen,
      held: this.held,
      observations: [...this.observations.entries()],
    });
  }

  /**
   * Put the world back to `serialized`, with every instant still an instant.
   *
   * The snapshot is JSON, so each `Date` came back as a string. The columns this model stands in for
   * are the store's own typed rows — a slot's two deadlines, a verdict's settled instant, a
   * completion's grant instant — and the product reads them as `Date`s, so a rollback has to restore
   * the types it serialized instead of handing the next real read a shape no store ever writes.
   */
  restore(serialized: string): void {
    const state = JSON.parse(serialized) as Record<string, any>;
    const instant = (value: Date | string): Date =>
      value instanceof Date ? new Date(value.getTime()) : new Date(value);
    const optionalInstant = (value: Date | string | null | undefined): Date | null =>
      value === null || value === undefined ? null : instant(value);

    this.slots.length = 0;
    this.slots.push(
      ...((state.slots ?? []) as SlotRow[]).map((row) => ({
        ...row,
        reservedAt: instant(row.reservedAt),
        expiresAt: instant(row.expiresAt),
        completedAt: optionalInstant(row.completedAt),
      })),
    );
    // One verdict is the verdict of its slot: the rollback re-joins it to the slot row it settled.
    const slots = new Map(this.slots.map((row) => [row.submissionId, row]));
    this.verdicts.length = 0;
    this.verdicts.push(
      ...((state.verdicts ?? []) as { readonly slot: SlotRow; readonly verdict: ApiProofVerdict }[]).map(
        (entry) => ({
          slot: slots.get(entry.slot.submissionId) ?? entry.slot,
          verdict: {
            ...entry.verdict,
            effectiveExpiresAt: instant(entry.verdict.effectiveExpiresAt),
            settledAt: instant(entry.verdict.settledAt),
          },
        }),
      ),
    );
    this.completions.length = 0;
    this.completions.push(
      ...((state.completions ?? []) as CompletionRow[]).map((row) => ({
        ...row,
        grantedAt: instant(row.grantedAt),
        completedAt: optionalInstant(row.completedAt),
      })),
    );
    this.continuations.length = 0;
    this.continuations.push(
      ...((state.continuations ?? []) as ContinuationRow[]).map((row) => ({
        ...row,
        queuedAt: instant(row.queuedAt),
        retiredAt: optionalInstant(row.retiredAt),
        dueAt: optionalInstant(row.dueAt),
      })),
    );
    this.schedules.length = 0;
    this.schedules.push(
      ...((state.schedules ?? []) as World['schedules'][number][]).map((entry) => ({
        ...entry,
        dueAt: instant(entry.dueAt),
      })),
    );
    this.links.length = 0;
    this.links.push(
      ...((state.links ?? []) as LinkRow[]).map((row) => ({ ...row, linkedAt: instant(row.linkedAt) })),
    );
    this.audits.length = 0;
    this.audits.push(...((state.audits ?? []) as AuditEvent[]));
    this.verificationStatus = state.status;
    this.attemptsUsed = state.used;
    this.verificationCompletedAt = optionalInstant(state.completedAt);
    this.successfulSubmissionId = state.success;
    this.intentState = state.intent;
    this.intentTerminalAt = optionalInstant(state.terminalAt);
    this.turnOpen = state.turn;
    this.held = state.held;
    this.observations.clear();
    for (const [key, value] of (state.observations ?? []) as [
      string,
      { readonly outcome: 'matched' | 'mismatched'; readonly observedAt: Date | string },
    ][]) {
      this.observations.set(key, { outcome: value.outcome, observedAt: instant(value.observedAt) });
    }
  }
}

// ---------------------------------------------------------------- store, transaction, lock

function transactionScope(world: World): ConciergeTransactionScope {
  const scope = {
    intake: {
      async lockAccess() {
        world.log.push('intake:lockAccess');
        return {
          kind: 'locked' as const,
          principal: world.principal(),
          kid: world.kid(),
          ownerId: OWNER_ID,
          conversation: world.conversation(),
        };
      },
      async lockWorkBinding(input: { readonly conversationId: string }) {
        world.log.push('intake:lockWorkBinding');
        // This world models exactly one conversation's rows: a candidate of any other conversation is one
        // whose binding this composition cannot resolve, which is its own pause.
        if (input.conversationId !== CONVERSATION_ID) return { kind: 'conversation_not_found' as const };
        return {
          kind: 'locked' as const,
          principal: world.principal(),
          kid: world.kid(),
          conversation: world.conversation(),
          receipt: world.receipt(),
          turn: world.turnOpen
            ? { conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, reservedAt: START }
            : null,
        };
      },
      async lockCaseConversation() {
        world.log.push('intake:lockCaseConversation');
        return world.conversation();
      },
      /**
       * The receipt of exactly this `(C, M)`, read without locking it.
       *
       * Retention judges the admission's own 24-hour recovery window before a completion may carry a
       * live continuation, so the same stored receipt the settlement and the work drain read is read
       * here. It is deliberately not written to `world.log`: the reads a scenario already asserts are
       * the ones that decide the outcome, and this probe decides one flag.
       */
      async readReceipt() {
        return world.receipt();
      },
    },
    verifications: {
      async findById() {
        return world.verification();
      },
      async reserveApiAttempt(input: {
        readonly verificationId: string;
        readonly conversationId: string;
        readonly clientMessageId: string;
        readonly challengeAlias: string;
        readonly submissionId: string;
        readonly attemptedAt: string;
        readonly expectedAttemptsUsed: number;
      }) {
        world.log.push('verifications:reserveApiAttempt');
        if (input.verificationId !== VERIFICATION_ID) return { kind: 'not_found' as const };
        if (
          input.conversationId !== CONVERSATION_ID ||
          input.clientMessageId !== CLIENT_MESSAGE_ID ||
          input.challengeAlias !== CHALLENGE_ALIAS
        ) {
          return { kind: 'scope_mismatch' as const };
        }
        const recorded = world.slotOf(input.submissionId);
        if (recorded !== undefined) {
          return {
            kind: 'recorded' as const,
            verification: world.verification(),
            reservation: reservationOf(recorded),
            outcome: recorded.outcome,
            attemptsRemaining: 0,
          };
        }
        if (world.verificationStatus !== 'pending') {
          return { kind: 'blocked' as const, reason: 'verification_not_pending' as const, verification: world.verification() };
        }
        if (world.slots.some((slot) => slot.outcome === 'pending')) {
          return { kind: 'pending' as const, verification: world.verification() };
        }
        if (world.attemptsUsed !== input.expectedAttemptsUsed) {
          return { kind: 'attempt_conflict' as const, verification: world.verification() };
        }
        world.attemptsUsed += 1;
        const slot: SlotRow = {
          submissionId: input.submissionId,
          reservationId: world.slots.length === 0 ? RESERVATION_A : RESERVATION_B,
          attemptNumber: world.attemptsUsed,
          reservedAt: new Date(input.attemptedAt),
          expiresAt: DEADLINE,
          outcome: 'pending',
          completedAt: null,
        };
        world.slots.push(slot);
        return {
          kind: 'reserved' as const,
          verification: world.verification(),
          reservation: reservationOf(slot),
          scope: world.scope(),
        };
      },
      async settleApiAttempt(input: {
        readonly verificationId: string;
        readonly conversationId: string;
        readonly clientMessageId: string;
        readonly challengeAlias: string;
        readonly reservationId: string;
        readonly outcome: 'matched' | 'mismatched' | 'unknown';
        readonly completedAt: string;
      }) {
        world.log.push('verifications:settleApiAttempt');
        const slot = world.slots.find((entry) => entry.reservationId === input.reservationId);
        if (slot === undefined) return { kind: 'stale_reservation' as const, verification: world.verification() };
        const standing = world.verdictOf(slot.submissionId);
        if (standing !== null) {
          return { kind: 'recorded' as const, verification: world.verification(), verdict: standing, completion: null };
        }
        if (slot.outcome !== 'pending') {
          return { kind: 'stale_reservation' as const, verification: world.verification() };
        }
        const at = new Date(input.completedAt);
        const live = world.verificationStatus === 'pending' && at.getTime() < DEADLINE.getTime();
        slot.outcome = live ? input.outcome : 'unknown';
        slot.completedAt = at;
        const verdict = (result: ApiProofVerdict['result']): ApiProofVerdict => {
          const row: ApiProofVerdict = {
            companyId: COMPANY_A,
            verificationId: VERIFICATION_ID,
            submissionRef: slot.submissionId,
            conversationId: CONVERSATION_ID,
            clientMessageId: CLIENT_MESSAGE_ID,
            challengeAlias: CHALLENGE_ALIAS,
            reservationId: slot.reservationId,
            attemptNumber: slot.attemptNumber,
            result,
            effectiveLimit: world.attemptLimit,
            effectiveExpiresAt: DEADLINE,
            settledAt: at,
          };
          world.verdicts.push({ slot, verdict: row });
          return row;
        };
        if (!live) {
          return {
            kind: 'superseded' as const,
            reason: world.verificationStatus !== 'pending' ? ('verification_not_pending' as const) : ('verification_expired' as const),
            verification: world.verification(),
            verdict: verdict(world.verificationStatus === 'pending' ? 'expired' : 'unknown'),
          };
        }
        if (input.outcome === 'unknown') {
          return { kind: 'settled' as const, verification: world.verification(), verdict: verdict('unknown'), completion: null };
        }
        if (input.outcome === 'mismatched') {
          const exhausted = world.attemptsUsed >= world.attemptLimit && !world.slots.some((entry) => entry.outcome === 'pending');
          if (exhausted) {
            world.verificationStatus = 'locked';
            world.verificationCompletedAt = at;
          }
          return {
            kind: 'settled' as const,
            verification: world.verification(),
            verdict: verdict(exhausted ? 'locked' : 'mismatched'),
            completion: null,
          };
        }
        world.verificationStatus = 'succeeded';
        world.verificationCompletedAt = at;
        world.successfulSubmissionId = slot.submissionId;
        const completion: CompletionRow = {
          verificationId: VERIFICATION_ID,
          submissionRef: slot.submissionId,
          submissionId: slot.submissionId,
          conversationId: CONVERSATION_ID,
          clientMessageId: CLIENT_MESSAGE_ID,
          challengeAlias: CHALLENGE_ALIAS,
          caseId: CASE_ID,
          reservationId: slot.reservationId,
          attemptNumber: slot.attemptNumber,
          grantedAt: at,
          state: 'outstanding',
          completedAt: null,
        };
        world.completions.push(completion);
        return {
          kind: 'settled' as const,
          verification: world.verification(),
          verdict: verdict('verified'),
          completion: completionOf(world, completion),
        };
      },
      async settle(input: {
        readonly verificationId: string;
        readonly expectedStatus: VerificationStatus;
        readonly status: VerificationStatus;
        readonly completedAt?: string;
      }) {
        world.log.push('verifications:settle');
        if (input.verificationId !== VERIFICATION_ID) throw new Error('another challenge');
        if (world.verificationStatus === input.expectedStatus) {
          world.verificationStatus = input.status;
          world.verificationCompletedAt = input.completedAt === undefined ? null : new Date(input.completedAt);
        }
        return world.verification();
      },
      async hasSuccessfulProofSubmission(input: { readonly submissionId: string }) {
        world.log.push('verifications:hasSuccessfulProofSubmission');
        return world.verificationStatus === 'succeeded' && world.successfulSubmissionId === input.submissionId;
      },
    },
    issuance: {
      async lockTarget() {
        world.log.push('issuance:lockTarget');
        return {
          case: { serviceCase: world.serviceCase(), origin: world.origin() },
          intent: world.intent(),
        };
      },
      async terminate(input: {
        readonly expectedState: IssuanceIntent['state'];
        readonly state: 'expired' | 'unavailable';
      }) {
        world.log.push(`issuance:terminate:${input.state}`);
        if (world.intentState !== input.expectedState) return { kind: 'unchanged' as const, intent: world.intent() };
        world.intentState = input.state;
        world.intentTerminalAt = world.clock;
        return { kind: 'advanced' as const, intent: world.intent() };
      },
      async clearHeld() {
        world.log.push('issuance:clearHeld');
        world.held = false;
        return true;
      },
      async releaseTurn() {
        world.log.push('issuance:releaseTurn');
        world.turnOpen = false;
        return true;
      },
      async readProtectedHandle() {
        world.log.push('issuance:readProtectedHandle');
        return HANDLE;
      },
    },
    proof: {
      async resolveChallenge(input: { readonly conversationId: string; readonly challengeAlias: string }) {
        if (input.conversationId !== CONVERSATION_ID || input.challengeAlias !== CHALLENGE_ALIAS) return null;
        return { ...world.scope(), scoped: world.challengeScoped };
      },
      async registerScope() {
        world.log.push('proof:registerScope');
        world.challengeScoped = true;
        return world.scope();
      },
      /**
       * The conversation's own challenge, as the shared case read authority reads it: both the authority
       * and the held resume name exactly this conversation's record.
       */
      async readConversationChallenge() {
        world.log.push('proof:readConversationChallenge');
        return {
          challengeAlias: CHALLENGE_ALIAS,
          caseId: CASE_ID,
          clientMessageId: CLIENT_MESSAGE_ID,
          verificationId: VERIFICATION_ID,
          expiresAt: DEADLINE,
          issuanceState: world.intentState,
          activatedAt: START,
          promptedAt: START,
          verificationStatus: world.verificationStatus,
          pendingReservationId: null,
          pendingAttemptNumber: null,
          pendingSubmissionId: null,
          pendingSubmissionExpiresAt: null,
          verifiedSubmissionId: null,
        };
      },
      /** The proof's own scope: its exact verification and the deadline it was granted under. */
      async readScope() {
        world.log.push('proof:readScope');
        return world.scope();
      },
      async readSubmission(input: { readonly submissionId: string }) {
        world.log.push('proof:readSubmission');
        const slot = world.slotOf(input.submissionId);
        if (slot === undefined) return { kind: 'absent' as const };
        const verdict = world.verdictOf(input.submissionId);
        if (verdict !== null) {
          const completion = world.completionOf(input.submissionId);
          return {
            kind: 'verdict' as const,
            verdict,
            completion: completion === undefined ? null : completionOf(world, completion),
          };
        }
        if (slot.outcome === 'pending') {
          return {
            kind: 'pending' as const,
            reservationId: slot.reservationId,
            attemptNumber: slot.attemptNumber,
            reservedAt: slot.reservedAt,
            expiresAt: slot.expiresAt,
          };
        }
        return { kind: 'spent' as const, outcome: slot.outcome };
      },
      /**
       * The persisted queue's own page: queued rows whose schedule is due at this pass's instant, in one
       * total order — due instant first, then the row's identity. It is the repository's read, modelled
       * with the same predicate and the same order, and the module's bound is respected.
       */
      async readDueContinuations(input: { readonly at: Date; readonly limit?: number }) {
        world.log.push('proof:readDueContinuations');
        const at = input.at.getTime();
        const limit = input.limit ?? 16;
        return world.continuations
          .filter((row) => row.state === 'queued')
          .filter((row) => (row.dueAt ?? row.queuedAt).getTime() <= at)
          .map((row) => continuationCandidate(world, row))
          .sort(
            (left, right) =>
              left.dueAt.getTime() - right.dueAt.getTime() ||
              left.conversationId.localeCompare(right.conversationId) ||
              left.clientMessageId.localeCompare(right.clientMessageId) ||
              left.challengeAlias.localeCompare(right.challengeAlias),
          )
          .slice(0, limit);
      },
      async readCompletion() {
        const completion = world.completions[0];
        return completion === undefined ? null : completionOf(world, completion);
      },
      async lockCompletion() {
        world.log.push('proof:lockCompletion');
        const completion = world.completions[0];
        return completion === undefined ? null : completionOf(world, completion);
      },
      async markComplete(input: { readonly at: Date }) {
        world.log.push('proof:markComplete');
        const completion = world.completions[0];
        if (completion === undefined || completion.state !== 'outstanding') return null;
        completion.state = 'completed';
        completion.completedAt = input.at;
        return completionOf(world, completion);
      },
      async retireCompletion(input: { readonly at: Date }) {
        world.log.push('proof:retireCompletion');
        const completion = world.completions[0];
        if (completion === undefined || completion.state !== 'outstanding') return null;
        completion.state = 'retired';
        completion.completedAt = input.at;
        return completionOf(world, completion);
      },
      async readContinuation() {
        const row = world.continuations[0];
        return row === undefined ? null : continuationOf(row);
      },
      async enqueueContinuation(input: { readonly caseId: string; readonly at: Date }) {
        world.log.push('proof:enqueueContinuation');
        const existing = world.continuations[0];
        if (existing !== undefined) return { kind: 'existing' as const, continuation: continuationOf(existing) };
        const row: ContinuationRow = {
          dueAt: input.at,
          attemptCount: 0,
          scheduleVersion: 0,
          conversationId: CONVERSATION_ID,
          clientMessageId: CLIENT_MESSAGE_ID,
          challengeAlias: CHALLENGE_ALIAS,
          caseId: input.caseId,
          queuedAt: input.at,
          state: 'queued',
          retiredAt: null,
          completedAt: null,
        };
        world.continuations.push(row);
        return { kind: 'queued' as const, continuation: continuationOf(row) };
      },
      async retireContinuation(input: { readonly at: Date }) {
        world.log.push('proof:retireContinuation');
        const row = world.continuations[0];
        if (row === undefined || row.state !== 'queued') return null;
        row.state = 'retired';
        row.retiredAt = input.at;
        row.dueAt = null;
        return continuationOf(row);
      },
      async completeContinuation(input: { readonly at: Date }) {
        world.log.push('proof:completeContinuation');
        const row = world.continuations[0];
        if (row === undefined || row.state !== 'queued') return null;
        row.state = 'completed';
        row.completedAt = input.at;
        row.dueAt = null;
        return continuationOf(row);
      },
      /**
       * The scheduling compare-and-set of one queue row: it lands only on the row this pass read, still
       * queued at the generation it read, and it advances that generation by exactly one. Everything else
       * — the row another pass re-scheduled, the row an explicit authorized rebind reset, the row that
       * reached a terminal state — writes nothing and answers null.
       */
      async pauseContinuation(input: {
        readonly conversationId: string;
        readonly clientMessageId: string;
        readonly challengeAlias: string;
        readonly expectedScheduleVersion: number;
        readonly dueAt: Date;
        readonly attemptCount: number;
      }) {
        world.log.push('proof:pauseContinuation');
        world.schedules.push({ ...input });
        const row = world.continuations.find(
          (entry) =>
            entry.conversationId === input.conversationId &&
            entry.clientMessageId === input.clientMessageId &&
            entry.challengeAlias === input.challengeAlias,
        );
        if (row === undefined || row.state !== 'queued') return null;
        if (row.scheduleVersion !== input.expectedScheduleVersion) return null;
        row.dueAt = input.dueAt;
        row.attemptCount = input.attemptCount;
        row.scheduleVersion += 1;
        return continuationOf(row);
      },
      /** The queue's half of an explicit authorized rebind, in the retry's own transaction. */
      async reauthorizeContinuation(input: { readonly conversationId: string; readonly clientMessageId: string }) {
        world.log.push('proof:reauthorizeContinuation');
        let moved = 0;
        for (const row of world.continuations) {
          if (row.state !== 'queued') continue;
          if (row.conversationId !== input.conversationId) continue;
          if (row.clientMessageId !== input.clientMessageId) continue;
          row.dueAt = world.at();
          row.attemptCount = 0;
          row.scheduleVersion += 1;
          moved += 1;
        }
        return moved;
      },
      async hasOutstandingWork() {
        world.log.push('proof:hasOutstandingWork');
        return (
          world.slots.some((slot) => slot.outcome === 'pending') ||
          world.completions.some((completion) => completion.state === 'outstanding')
        );
      },
      async hasPendingAttempt() {
        world.log.push('proof:hasPendingAttempt');
        return world.slots.some((slot) => slot.outcome === 'pending');
      },
      async readOutstandingCompletions() {
        world.log.push('proof:readOutstandingCompletions');
        return world.completions
          .filter((row) => row.state === 'outstanding')
          .map((row) => outstandingCandidate(row));
      },
      async readVerdictForRef(input: { readonly submissionRef: string }) {
        world.log.push('proof:readVerdictForRef');
        return world.verdicts.find((entry) => entry.verdict.submissionRef === input.submissionRef)?.verdict ?? null;
      },
    },
    cases: {
      async findById() {
        return world.serviceCase();
      },
      async linkChannel(input: {
        readonly verificationId: string;
        readonly channelAddress: { readonly channel: 'web_chat'; readonly address: string };
        readonly linkedAt: string;
      }) {
        world.log.push('cases:linkChannel');
        const taken = world.foreignLink?.verificationId ?? null;
        if (taken === null) {
          // The store's insert is `ON CONFLICT ("caseId", "channel", "address") DO NOTHING`: a replay
          // of the same grant finds the link the first completion wrote instead of a second row.
          const standing = world.links.find(
            (link) =>
              link.channel === input.channelAddress.channel && link.address === input.channelAddress.address,
          );
          if (standing === undefined) {
            world.links.push({
              channel: input.channelAddress.channel,
              address: input.channelAddress.address,
              verificationId: input.verificationId,
              linkedAt: new Date(input.linkedAt),
            });
          }
        }
        return {
          ...world.serviceCase(),
          linkedChannels: [
            {
              channelAddress: input.channelAddress,
              linkedAt: input.linkedAt,
              verificationId: taken ?? input.verificationId,
            },
          ],
        } as unknown as ServiceCase;
      },
    },
    origin: {
      async read() {
        return world.origin();
      },
    },
    guard: {
      settings: {
        async fence() {
          world.log.push('guard:fence');
          world.fences += 1;
        },
        async readActive() {
          world.log.push('guard:readActive');
          return { companyId: COMPANY_A, revision: world.revision };
        },
      },
    },
    messages: {
      async findById(_companyId: string, messageId: string) {
        world.log.push('messages:findById');
        return world.messages.get(messageId) ?? null;
      },
      async recordOutbound(message: { readonly messageId: string }) {
        world.log.push('messages:recordOutbound');
        world.replies.push(message.messageId);
        return message;
      },
    },
    visibility: {
      async stamp(input: { readonly messageId: string }) {
        world.log.push('visibility:stamp');
        world.stamps.push(input.messageId);
        return { kind: 'stamped' as const, sequence: 3n };
      },
    },
    audit: {
      async append(event: AuditEvent) {
        world.log.push('audit:append');
        world.audits.push(event);
        return event;
      },
      async appendExact(event: AuditEvent) {
        world.log.push('audit:appendExact');
        const standing = world.audits.find((entry) => entry.eventId === event.eventId);
        if (standing !== undefined) {
          return JSON.stringify(standing) === JSON.stringify(event)
            ? { kind: 'replayed' as const }
            : { kind: 'conflict' as const };
        }
        world.audits.push(event);
        return { kind: 'appended' as const };
      },
    },
  };
  return scope as unknown as ConciergeTransactionScope;
}

function reservationOf(slot: SlotRow) {
  return {
    reservationId: slot.reservationId,
    companyId: COMPANY_A,
    verificationId: VERIFICATION_ID,
    attemptNumber: slot.attemptNumber,
    reservedAt: slot.reservedAt.toISOString(),
    effectiveLimit: 2,
    effectiveExpiresAt: slot.expiresAt.toISOString(),
    outcome: slot.outcome,
    ...(slot.completedAt === null ? {} : { completedAt: slot.completedAt.toISOString() }),
  };
}

function completionOf(world: World, row: CompletionRow) {
  void world;
  return {
    companyId: COMPANY_A,
    verificationId: row.verificationId,
    submissionRef: row.submissionRef,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    caseId: row.caseId,
    reservationId: row.reservationId,
    attemptNumber: row.attemptNumber,
    grantedAt: row.grantedAt,
    state: row.state,
    completedAt: row.completedAt,
  };
}

function continuationOf(row: ContinuationRow): ApiProofContinuation {
  return {
    companyId: COMPANY_A,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    caseId: row.caseId,
    state: row.state,
    queuedAt: row.queuedAt,
    retiredAt: row.retiredAt,
    completedAt: row.completedAt,
    dueAt: row.dueAt,
    attemptCount: row.attemptCount,
    scheduleVersion: row.scheduleVersion,
  };
}

function continuationCandidate(world: World, row: ContinuationRow): ContinuationCandidate {
  void world;
  return {
    companyId: COMPANY_A,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    caseId: row.caseId,
    principalId: PRINCIPAL_A,
    ownerId: OWNER_ID,
    address: ADDRESS,
    admittingKidId: KID_A,
    eligibleKidId: KID_A,
    queuedAt: row.queuedAt,
    dueAt: row.dueAt ?? row.queuedAt,
    attemptCount: row.attemptCount,
    scheduleVersion: row.scheduleVersion,
  };
}

/** One outstanding completion as the internal scan reads it: durable facts and the conversation. */
function outstandingCandidate(row: CompletionRow): OutstandingCompletionCandidate {
  return {
    companyId: COMPANY_A,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    caseId: row.caseId,
    verificationId: row.verificationId,
    submissionRef: row.submissionRef,
    reservationId: row.reservationId,
    attemptNumber: row.attemptNumber,
    grantedAt: row.grantedAt,
    principalId: PRINCIPAL_A,
    ownerId: OWNER_ID,
    address: ADDRESS,
  };
}

/** The store, its transaction boundary and the conversation's session lock. */
function buildStore(world: World) {
  const store = {
    async transaction<T>(_companyId: string, work: (tx: ConciergeTransactionScope) => Promise<T>): Promise<T> {
      const before = world.snapshot();
      world.openTransactions += 1;
      world.log.push('tx:begin');
      try {
        const result = await work(transactionScope(world));
        world.log.push('tx:commit');
        return result;
      } catch (error) {
        world.restore(before);
        world.log.push('tx:rollback');
        throw error;
      } finally {
        world.openTransactions -= 1;
      }
    },
  };
  const sessionLock = async <T>(_companyId: string, _address: string, work: () => Promise<T>): Promise<T> => {
    world.sessionDepth += 1;
    world.log.push('session:enter');
    try {
      return await work();
    } finally {
      world.sessionDepth -= 1;
      world.log.push('session:exit');
    }
  };
  return { store: store as unknown as ConciergeStore, sessionLock };
}

/** The fixture connector, answering from the world's own typed observations. */
function buildConnector(world: World): FixtureProofConnector {
  return {
    connectorId: FIXTURE_PROOF_CONNECTOR_ID,
    adapter: 'fixture',
    async check(command: FixtureProofCheckCommand): Promise<FixtureProofCheckResult> {
      world.log.push('connector:check');
      world.checks.push(command);
      // A check is a provider entry and never runs inside a row transaction.
      if (world.openTransactions !== 0) throw new Error('the connector was called with a transaction open');
      if (world.sessionDepth !== 1) throw new Error('the connector was called without the session lock');
      // A provider that cannot record the entry claims nothing at all: one typed `unknown`, no verdict.
      if (!world.providerAvailable) return { kind: 'unknown', reason: 'ledger_unavailable', observedAt: world.at() };
      const standing = world.observations.get(command.correlation);
      if (standing !== undefined) {
        return {
          kind: 'checked',
          companyId: command.companyId,
          verificationId: command.verificationId,
          issueKey: command.issueKey,
          correlation: command.correlation,
          outcome: standing.outcome,
          observedAt: standing.observedAt,
          realized: false,
        };
      }
      const outcome = command.answer === ANSWER ? ('matched' as const) : ('mismatched' as const);
      world.observations.set(command.correlation, { outcome, observedAt: world.at() });
      return {
        kind: 'checked',
        companyId: command.companyId,
        verificationId: command.verificationId,
        issueKey: command.issueKey,
        correlation: command.correlation,
        outcome,
        observedAt: world.at(),
        realized: true,
      };
    },
    async lookupResult(query: FixtureProofResultQuery): Promise<FixtureProofResultLookup> {
      world.log.push('connector:lookupResult');
      world.lookups.push(query);
      if (world.openTransactions !== 0) throw new Error('the result lookup ran with a row transaction open');
      if (world.sessionDepth !== 1) throw new Error('the result lookup ran without the session lock');
      const standing = world.observations.get(query.correlation);
      if (standing === undefined) return { kind: 'unknown', reason: 'absent' };
      return {
        kind: 'found',
        companyId: query.companyId,
        verificationId: query.verificationId,
        issueKey: query.issueKey,
        correlation: query.correlation,
        outcome: standing.outcome,
        observedAt: standing.observedAt,
      };
    },
  };
}

/**
 * The held-turn reply seam, as a composition injects it.
 *
 * The model and the guard's publication are the continuation pass's two slow steps; the projection's last
 * read is where a test lets the world move, because it is the only instant between the two field reviews
 * and the dispatch check that exists there.
 */
function buildHeldReply(
  world: World,
  kind: HeldReplyDraft['kind'] = 'reply',
): ConversationHeldReplySeam {
  const seam = {
    model: {
      async draft(view: HeldTurnView) {
        world.log.push('model');
        world.views.push(view);
        world.modelInsideTransaction = world.openTransactions !== 0;
        return { kind, text: 'Synthetic reply from the local fixture.' };
      },
    },
    publication: {
      async publish() {
        return null;
      },
      async publishWithOrigin(
        _scope: unknown,
        message: {
          readonly messageId: string;
          readonly content: { readonly kind: 'text'; readonly text: string };
        },
      ) {
        world.log.push('publication:publish');
        world.publishedTexts.push(message.content.text);
        return { kind: 'admitted' as const, origin: 'original' as const, message };
      },
    },
    // The read-only appointment port: it records the scope it was handed and answers the one configured
    // appointment. It has no write and no second method, so a pass can only read under a proved scope.
    bookingFacts: {
      async read(input: {
        readonly companyId: string;
        readonly caseId: string;
        readonly resourceId: string;
      }) {
        world.log.push('appointment');
        world.appointmentReads.push(input);
        return {
          kind: 'available' as const,
          appointment: { date: '2026-03-06', startTime: '10:00', timeZone: 'Europe/London' },
        };
      },
    },
    projection: {
      async readRevision() {
        world.log.push('revision');
        // The revision this view is projected under, read before the world moves: a pass that moved it
        // here reports the projected revision and only a later check can see the change.
        const revision = world.revision;
        if (world.movesBeforeDispatch === 'revision') world.revision = revision + 1;
        if (world.movesBeforeDispatch === 'deadline') world.setClock(now(120));
        world.movesBeforeDispatch = 'none';
        return revision;
      },
      async reviewMessage(input: { readonly text: string }) {
        world.log.push('review-message');
        if (world.reviewWithholds) return { kind: 'withhold' as const };
        return { kind: 'keep' as const, text: input.text };
      },
      async reviewCaseRequestSummary(input: { readonly text: string }) {
        world.log.push('review-summary');
        return { kind: 'keep' as const, text: input.text };
      },
    },
    directory: {
      async describe() {
        return {
          kind: 'found' as const,
          ownership: {
            companyId: COMPANY_A,
            resourceType: 'booking' as const,
            resourceId: 'aaaaaaaa-9999-4999-8999-999999999999',
            ownerActorIds: [OWNER_ID],
            registeredContacts: [],
          },
        };
      },
      async subjectsForContact() {
        return [OWNER_ID];
      },
    },
  };
  return seam as unknown as ConversationHeldReplySeam;
}

/** The issuance service's three judgements this path needs, on the world's committed rows. */
function buildIssuance(world: World): ConversationIssuanceService {
  return {
    async currentPolicyInTransaction() {
      return world.policyAvailable
        ? { kind: 'available' as const, policy: { attempts: world.attemptLimit, lifetimeSeconds: 900 } }
        : { kind: 'unavailable' as const };
    },
    async revalidateInTransaction() {
      return world.intentState === 'active' ? { kind: 'held' as const } : { kind: 'refused' as const, reason: 'case_unproven' as const };
    },
    async revalidateHeldContinuationInTransaction() {
      return world.intentState === 'active' ? { kind: 'held' as const } : { kind: 'refused' as const, reason: 'case_unproven' as const };
    },
  } as unknown as ConversationIssuanceService;
}

interface Harness {
  readonly world: World;
  readonly service: ConversationProofService;
  readonly authorization: string;
  readonly subject: string;
}

function harness(overrides: { readonly world?: World; readonly seams?: Record<string, unknown> } = {}): Harness {
  const world = overrides.world ?? new World();
  const authenticator = new ConversationAuthenticator({
    store: {
      async readCredential(kidId: string) {
        return kidId === KID_A ? storedKid() : null;
      },
    },
    credentialKeys: testKeyrings().credentialKeys,
    subjectKeys: testKeyrings().subjectKeys,
    companyId: COMPANY_A,
    endpoint: ENDPOINT,
    now: () => world.at(),
  });
  const { store, sessionLock } = buildStore(world);
  const service = new ConversationProofService({
    store,
    authenticator,
    issuance: buildIssuance(world),
    withChatSession: sessionLock,
    connector: buildConnector(world),
    companyId: COMPANY_A,
    endpoint: ENDPOINT,
    now: () => world.at(),
    ...(overrides.seams ?? {}),
  });
  return {
    world,
    service,
    authorization: bearerToken(KID_A, 'fixture-kid-secret'),
    subject: SUBJECT_A,
  };
}

const submitRequest = (overrides: Record<string, string> = {}) => ({
  authorization: '',
  subject: SUBJECT_A,
  conversationId: CONVERSATION_ID,
  challengeAlias: CHALLENGE_ALIAS,
  submissionId: SUBMISSION_A,
  proof: ANSWER,
  ...overrides,
});

const retryRequest = (overrides: Record<string, string> = {}) => ({
  authorization: '',
  subject: SUBJECT_A,
  conversationId: CONVERSATION_ID,
  challengeAlias: CHALLENGE_ALIAS,
  submissionId: SUBMISSION_A,
  ...overrides,
});

// --------------------------------------------------------------------------------- the tests

test('one fresh correct submission reserves one slot, checks once, grants once and answers verified', async () => {
  const { world, service, authorization, subject } = harness();
  world.setClock(now(60));

  const outcome = await service.submit({ ...submitRequest(), authorization, subject });

  assert.equal(outcome.ok, true, 'the submission is answered');
  assert.equal(outcome.ok === true && outcome.kind === 'verdict' ? outcome.outcome : null, 'verified');
  // One counted slot, one provider check with this slot's own correlation and handle.
  assert.equal(world.slots.length, 1);
  assert.equal(world.checks.length, 1);
  assert.equal(world.checks[0]?.correlation, RESERVATION_A);
  assert.equal(world.checks[0]?.expectedHandle, HANDLE);
  assert.equal(world.checks[0]?.slotDeadline?.getTime(), DEADLINE.getTime());
  assert.equal(world.lookups.length, 0, 'a fresh submission reads no result');
  // One verdict, one completion marked complete, one continuation, one success event and one link.
  assert.equal(world.verdicts.length, 1);
  assert.equal(world.verdicts[0]?.verdict.result, 'verified');
  assert.equal(world.completions.length, 1);
  assert.equal(world.completions[0]?.state, 'completed');
  assert.equal(world.continuations.length, 1);
  assert.equal(world.continuations[0]?.state, 'queued');
  assert.equal(world.links.length, 1);
  assert.equal(world.links[0]?.verificationId, VERIFICATION_ID);
  assert.equal(world.audits.length, 1);
  assert.equal(world.audits[0]?.kind, 'identity_verified');
  assert.equal(
    world.audits[0]?.eventId,
    identityVerifiedEventId(COMPANY_A, VERIFICATION_ID, SUBMISSION_A),
    'the success event id is the deterministic derivation of the grant',
  );
  assert.equal(world.audits[0]?.occurredAt, now(60).toISOString());
  // The turn is not released by a success: only a final reply, withholding or retirement releases it.
  assert.equal(world.turnOpen, true);
  // Every row transaction closed before the provider was asked, and the session lock was held.
  const checkAt = world.log.indexOf('connector:check');
  assert.ok(world.log.indexOf('tx:commit') < checkAt);
  assert.ok(world.log.indexOf('session:enter') < checkAt);
});

test('the final allowed mismatch locks the challenge and withholds the turn in the settling transaction', async () => {
  const { world, service, authorization, subject } = harness();
  world.attemptLimit = 1;
  world.setClock(now(60));

  const outcome = await service.submit({ ...submitRequest({ proof: 'not-the-answer' }), authorization, subject });

  assert.equal(outcome.ok === true && outcome.kind === 'verdict' ? outcome.outcome : null, 'locked');
  assert.equal(world.verdicts[0]?.verdict.result, 'locked');
  // The intent ends at its own stage, one withheld event is appended, the record is retired and the
  // exact occupied turn is released in the same transaction as the settlement. A lock reached before
  // the immutable deadline is a definitive withdrawal, never an expiry.
  assert.equal(world.intentState, 'unavailable');
  assert.equal(world.audits.length, 1);
  assert.equal(world.audits[0]?.kind, 'verification_withheld');
  assert.equal(world.audits[0]?.details?.terminal, 'unavailable');
  // The settlement already ended the record itself: the withholding leaves it exactly as it stands.
  assert.equal(world.verificationStatus, 'locked');
  assert.equal(world.held, false);
  assert.equal(world.turnOpen, false);
  assert.deepEqual(
    world.log.filter((entry) => entry === 'tx:commit').length,
    3,
    'the read-only preflight, the reservation and the settlement each committed once',
  );
});

test('a provider that cannot record the check is one public 503 and leaves the slot counted and unresolved', async () => {
  const { world, service, authorization, subject } = harness();
  world.setClock(now(60));
  // The provider's own typed answer to a valid request: it could not record the call.
  world.providerAvailable = false;

  const outcome = await service.submit({ ...submitRequest(), authorization, subject });

  assert.equal(outcome.ok, false, 'a check nobody could record is not a verdict');
  assert.equal(outcome.ok === false ? outcome.status : null, 503);
  assert.equal(outcome.ok === false ? outcome.code : null, 'temporarily_unavailable');
  assert.equal(outcome.ok === false ? outcome.reason : null, 'provider_unavailable');
  // The one counted slot stands: the entry was made, so a later reconciliation may still settle it.
  assert.equal(world.slots.length, 1);
  assert.equal(world.slots[0]?.outcome, 'pending');
  assert.equal(world.attemptsUsed, 1, 'the slot was counted exactly once');
  assert.equal(world.checks.length, 1, 'the provider was asked exactly once');
  assert.equal(world.lookups.length, 0, 'an unavailable check reads no result');
  // Nothing was claimed: no verdict, no completion, no link, no audit, no continuation, no release.
  assert.equal(world.verdicts.length, 0);
  assert.equal(world.completions.length, 0);
  assert.equal(world.continuations.length, 0);
  assert.equal(world.links.length, 0);
  assert.equal(world.audits.length, 0);
  assert.equal(world.intentState, 'active');
  assert.equal(world.verificationStatus, 'pending');
  assert.equal(world.held, false);
  assert.equal(world.turnOpen, true, 'the held turn is still waiting for its reply');

  // The bodyless retry afterwards presents no answer and reads no result: it answers the pending status
  // and takes no second slot and no second provider call, and it writes nothing at all.
  const afterUnavailable = world.snapshot();
  const retried = await service.retry({ ...retryRequest(), authorization, subject });
  assert.equal(retried.ok, false);
  assert.equal(retried.ok === false ? retried.status : null, 503);
  assert.equal(retried.ok === false ? retried.reason : null, 'verification_pending');
  assert.equal(world.slots.length, 1);
  assert.equal(world.checks.length, 1);
  assert.equal(world.verdicts.length, 0);
  assert.equal(world.snapshot(), afterUnavailable, 'the retry wrote nothing at all');
});

/**
 * One matched settlement whose completer never committed: the verdict, its completion and the success
 * are durable, and the process that owed the link, the event and the continuation died.
 *
 * The seam throws inside the completer's own transaction, so every write it made rolls back and the
 * completion is left outstanding — exactly the state a process killed mid-commit leaves behind.
 */
async function interruptedMatch(): Promise<{
  readonly world: World;
  readonly authorization: string;
  readonly subject: string;
}> {
  const world = new World();
  world.setClock(now(60));
  const stopped = harness({
    world,
    seams: {
      beforeCompletionCommit: async () => {
        throw new Error('the completer stopped before its transaction returned');
      },
    },
  });
  const interrupted = await stopped.service.submit({
    ...submitRequest(),
    authorization: stopped.authorization,
    subject: stopped.subject,
  });
  assert.equal(interrupted.ok, false, 'the answer of an interrupted completion is recoverable');
  assert.equal(world.completions[0]?.state, 'outstanding');
  assert.equal(world.links.length, 0, 'the aborted transaction linked nothing');
  assert.equal(world.audits.length, 0, 'the aborted transaction appended nothing');
  assert.equal(world.continuations.length, 0, 'the aborted transaction queued nothing');
  return { world, authorization: stopped.authorization, subject: stopped.subject };
}

test('a completion whose grant has ended is still repaired as history, with a retired continuation', async () => {
  const { world } = await interruptedMatch();

  // The grant's own deadline passes, the challenge ends and the trusted target is no longer provable:
  // none of that may withhold the history the settlement already earned.
  world.setClock(new Date(DEADLINE.getTime() + 60_000));
  world.intentState = 'expired';
  world.intentTerminalAt = world.at();
  world.policyAvailable = false;

  const second = harness({ world });
  const repaired = await second.service.complete({
    ...retryRequest(),
    authorization: second.authorization,
    subject: second.subject,
  });

  assert.equal(repaired.ok, true);
  assert.equal(repaired.ok === true && repaired.kind === 'completed' ? repaired.completed : null, true);
  assert.equal(
    repaired.ok === true && repaired.kind === 'completed' ? repaired.continuationQueued : null,
    false,
    'a closed window queues no runnable continuation',
  );
  // The secure history stands at the instant it was earned, not at the instant it was repaired.
  assert.equal(world.links.length, 1);
  assert.equal(world.links[0]?.verificationId, VERIFICATION_ID);
  assert.equal(world.links[0]?.linkedAt.toISOString(), now(60).toISOString());
  assert.equal(world.audits.length, 1);
  assert.equal(world.audits[0]?.kind, 'identity_verified');
  assert.equal(
    world.audits[0]?.eventId,
    identityVerifiedEventId(COMPANY_A, VERIFICATION_ID, SUBMISSION_A),
    'the success event is the deterministic derivation of the durable grant',
  );
  assert.equal(world.audits[0]?.occurredAt, now(60).toISOString());
  assert.equal(world.completions[0]?.state, 'completed');
  assert.equal(world.continuations[0]?.state, 'retired', 'the continuation is retired instead of run');
  // No access was granted and no effect resumed: no second provider call, one success, a held turn.
  assert.equal(world.checks.length, 1);
  assert.equal(world.lookups.length, 0);
  assert.equal(world.verificationStatus, 'succeeded');
  assert.equal(world.turnOpen, true);
});

test('the internal repair pass writes the same history from durable facts and mints nothing', async () => {
  const { world } = await interruptedMatch();
  world.setClock(new Date(DEADLINE.getTime() + 60_000));
  world.intentState = 'expired';
  world.intentTerminalAt = world.at();

  // No credential and no public submission identity is composed into this service at all: the scan
  // reads the completion's own tenant, challenge, reference, slot and grant instant.
  const { service } = harness({ world });
  const summary = await service.repair();

  assert.deepEqual(summary, { scanned: 1, repaired: 1, retired: 1, replayed: 0, paused: 0 });
  assert.equal(world.links.length, 1);
  assert.equal(world.links[0]?.linkedAt.toISOString(), now(60).toISOString());
  assert.equal(world.audits.length, 1);
  assert.equal(
    world.audits[0]?.eventId,
    identityVerifiedEventId(COMPANY_A, VERIFICATION_ID, SUBMISSION_A),
    'the reference the settlement wrote derives the same event as the exact submission',
  );
  assert.equal(world.audits[0]?.occurredAt, now(60).toISOString());
  assert.equal(world.completions[0]?.state, 'completed');
  assert.equal(world.continuations[0]?.state, 'retired');
  assert.equal(world.checks.length, 1, 'a repair never asks the provider');
  // The scan decided nothing; the repair ran under the conversation's own session lock, in its own
  // transaction, on the rows it re-read.
  const scanAt = world.log.indexOf('proof:readOutstandingCompletions');
  const lockAt = world.log.indexOf('session:enter', scanAt);
  assert.ok(scanAt >= 0 && lockAt > scanAt);
  assert.ok(world.log.indexOf('proof:lockCompletion', lockAt) > lockAt);
  // A second pass finds nothing outstanding: the repair is idempotent by its own durable facts.
  assert.deepEqual(await service.repair(), { scanned: 0, repaired: 0, retired: 0, replayed: 0, paused: 0 });
  assert.equal(world.audits.length, 1, 'no second success event was ever appended');
});
test('a repair after the conversation’s own retirement records the history and queues nothing live', async () => {
  const { world } = await interruptedMatch();
  // Nothing about the challenge has closed: its intent is still active, its policy is readable and
  // its own window is open. What has closed is the conversation, at its 30-day retirement — and the
  // repair still has to finish the history the settlement owes it.
  world.conversationLive = false;
  const { service } = harness({ world });

  const summary = await service.repair();

  assert.deepEqual(summary, { scanned: 1, repaired: 1, retired: 1, replayed: 0, paused: 0 });
  // The completion and its verdict are kept exactly as the settlement wrote them; only the effect
  // that can no longer run under a retired conversation is retired.
  assert.equal(world.completions[0]?.state, 'completed');
  assert.equal(world.continuations[0]?.state, 'retired');
  assert.equal(world.links.length, 1);
  assert.equal(world.links[0]?.linkedAt.toISOString(), now(60).toISOString());
  assert.equal(world.audits.length, 1);
  assert.equal(world.audits[0]?.kind, 'identity_verified');
  // Nothing was asked of a provider and no access was granted for the retired conversation.
  assert.equal(world.checks.length, 1);
  assert.equal(world.lookups.length, 0);
  assert.equal(world.verificationStatus, 'succeeded');
});

test('a verified retry of a grant whose window has closed answers the closed challenge, never verified', async () => {
  const { world, service, authorization, subject } = harness();
  world.setClock(now(60));

  const granted = await service.submit({ ...submitRequest(), authorization, subject });
  assert.equal(granted.ok === true && granted.kind === 'verdict' ? granted.outcome : null, 'verified');
  assert.equal(world.completions[0]?.state, 'completed');

  // The clock is still inside the grant's own recorded deadline, so nothing here is the deadline's
  // own answer: what closed the window is the challenge's stored issuance, which this app no longer
  // holds — the ordinary expiry/resources judgement the history must survive and never be answered as
  // a live grant. The verdict, the completion and the event already stand.
  world.setClock(now(120));
  world.intentState = 'expired';
  world.intentTerminalAt = world.at();

  const second = harness({ world });
  const retried = await second.service.retry({
    ...retryRequest(),
    authorization: second.authorization,
    subject: second.subject,
  });

  assert.equal(retried.ok, false, 'a closed grant is refused, not acknowledged');
  assert.equal(retried.ok === false ? retried.status : null, 409);
  assert.equal(retried.ok === false ? retried.code : null, 'verification_unavailable');
  // The retry did re-prove the completion of its own grant: the one success event it names was found
  // standing, so the second exact append replayed instead of writing a second event.
  assert.equal(world.log.filter((entry) => entry === 'audit:appendExact').length, 2);
  // The durable history stands exactly as the settlement and its completion wrote it, including the
  // continuation that was queued while the window was open: a closed window discloses nothing live
  // and withdraws nothing from the record.
  assert.equal(world.links.length, 1);
  assert.equal(world.audits.length, 1);
  assert.equal(world.completions[0]?.state, 'completed');
  assert.equal(world.continuations[0]?.state, 'queued');
  // No provider call, no result lookup, no second slot and no released turn: a refusal is a refusal.
  assert.equal(world.checks.length, 1);
  assert.equal(world.lookups.length, 0);
  assert.equal(world.slots.length, 1);
  assert.equal(world.turnOpen, true);
});

/**
 * More than two pages of valid held continuations, plus the one turn a pass is supposed to run.
 *
 * The paused rows are ordinary queued continuations of other conversations — each with a completed grant,
 * a queued continuation and an instant it was paused at — and they are all due at this world's start, so
 * they are strictly older than the held turn behind them. A pass reads one bounded page, and every row it
 * could not run leaves the page with a later due instant of its own. That is what makes the turn behind
 * two full pages reachable at all, and it is why the rows are seeded *ahead* of it rather than beside it.
 */
const PAUSED_CONVERSATION_COUNT = 40;

function seedPausedContinuations(world: World): void {
  for (let index = 0; index < PAUSED_CONVERSATION_COUNT; index += 1) {
    const suffix = String(index + 1).padStart(4, '0');
    const queuedAt = new Date(START.getTime() + index);
    world.continuations.push({
      conversationId: `eeeeeeee-0000-4000-8000-00000000${suffix}`,
      clientMessageId: `ffffffff-0000-4000-8000-00000000${suffix}`,
      challengeAlias: `aaaaaaaa-0000-4000-8000-00000000${suffix}`,
      caseId: `bbbbbbbb-0000-4000-8000-00000000${suffix}`,
      queuedAt,
      state: 'queued',
      retiredAt: null,
      completedAt: null,
      dueAt: queuedAt,
      attemptCount: 2,
      scheduleVersion: 2,
    });
  }
}

/**
 * The world one held continuation resumes on.
 *
 * It is built through the service itself: one correct submission at one instant reserves its slot, grants
 * once, completes the identity and queues the continuation this pass runs. The held turn's own admitted
 * inbound is then the stored row the receipt names, at this conversation's private address on this case,
 * exactly as the intake's checkpoint would have written it.
 */
async function heldWorld(moves: World['movesBeforeDispatch'] = 'none'): Promise<World> {
  const world = new World();
  world.setClock(now(60));
  const { service, authorization, subject } = harness({ world });
  const granted = await service.submit({ ...submitRequest(), authorization, subject });
  assert.equal(granted.ok === true && granted.kind === 'verdict' ? granted.outcome : null, 'verified');
  assert.equal(world.completions[0]?.state, 'completed');
  assert.equal(world.continuations[0]?.state, 'queued');

  world.messages.set(MESSAGE_ID, {
    messageId: MESSAGE_ID,
    delivery: {
      channel: 'web_chat',
      deliveryId: CLIENT_MESSAGE_ID,
      receivedAt: START.toISOString(),
      provider: 'web-chat',
      authenticated: true,
      attempts: 1,
    },
    from: { channel: 'web_chat', address: ADDRESS },
    caseId: CASE_ID,
    contentType: 'text',
    text: HELD_TEXT,
  });
  world.held = true;
  world.movesBeforeDispatch = moves;
  return world;
}

test('a held continuation re-proves its dispatch authority and drafts one reply for it', async () => {
  const world = await heldWorld();
  const { service } = harness({ world, seams: { heldReply: buildHeldReply(world) } });
  const fencesBeforePass = world.fences;

  const summary = await service.tick();

  assert.deepEqual(summary, { scanned: 1, paused: 0, absent: 0, replied: 1, withheld: 0 });
  // One view, one draft, one reply — and the model was handed its view with no row transaction open.
  assert.equal(world.views.length, 1);
  assert.equal(world.modelInsideTransaction, false);
  assert.deepEqual(world.views[0], {
    channel: 'web_chat',
    caseId: CASE_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    requestedAt: now(60).toISOString(),
    text: HELD_TEXT,
    requestSummary: null,
  });
  // The exact re-proof is taken after both fields were reviewed and the revision was read, and before the
  // draft: the fence and the scope read that prove it sit between the two.
  const reviewed = world.log.lastIndexOf('revision');
  const fence = world.log.indexOf('guard:fence', reviewed);
  const scope = world.log.indexOf('proof:readScope', reviewed);
  const model = world.log.indexOf('model');
  assert.ok(reviewed >= 0, 'the revision in force was read after the two fields were reviewed');
  assert.ok(scope > reviewed && fence > scope, 'the dispatch check read the proof and then the revision');
  assert.ok(model > fence, 'the model was called only after the dispatch check had proved the view');
  // Three fences and no fewer: the projection's own, the dispatch check's and the publication's — the
  // publication half therefore keeps its independent proof of the revision it publishes under.
  assert.equal(world.fences - fencesBeforePass, 3);
  assert.ok(world.log.indexOf('publication:publish') > model, 'the reply is published after the draft');

  // The reply is this turn's own message, stamped as this conversation's assistant turn, and the
  // continuation, the held link and the occupied turn move with it.
  assert.deepEqual(world.replies, [
    heldReplyMessageId({
      companyId: COMPANY_A,
      conversationId: CONVERSATION_ID,
      clientMessageId: CLIENT_MESSAGE_ID,
      challengeAlias: CHALLENGE_ALIAS,
    }),
  ]);
  assert.deepEqual(world.stamps, world.replies);
  assert.equal(world.continuations[0]?.state, 'completed');
  assert.equal(world.held, false);
  assert.equal(world.turnOpen, false);
});

test('a status answer reads the appointment once, after the draft, under the proved scope', async () => {
  const world = await heldWorld();
  const { service } = harness({ world, seams: { heldReply: buildHeldReply(world, 'booking_status') } });

  const summary = await service.tick();

  assert.deepEqual(summary, { scanned: 1, paused: 0, absent: 0, replied: 1, withheld: 0 });
  // Exactly one read, of exactly the scope this turn's authority proved: this company, this case and the
  // internal resource reference the view was prepared with — never a selector the model or a customer named.
  assert.deepEqual(world.appointmentReads, [
    { companyId: COMPANY_A, caseId: CASE_ID, resourceId: 'aaaaaaaa-9999-4999-8999-999999999999' },
  ]);
  // The draft comes first, and the model was handed no fact: the read is taken after it, and the sentence a
  // customer reads is this app's own copy of that read, never the model's wording.
  assert.ok(world.log.indexOf('model') < world.log.indexOf('appointment'), 'the read follows the draft');
  assert.deepEqual(world.views.length, 1);
  assert.deepEqual(world.publishedTexts, [
    bookingStatusCopy({
      kind: 'available',
      appointment: { date: '2026-03-06', startTime: '10:00', timeZone: 'Europe/London' },
    }),
  ]);
});

test('a declined change and an ordinary reply read no appointment at all', async () => {
  for (const kind of ['declined_change', 'reply'] as const) {
    const world = await heldWorld();
    const { service } = harness({ world, seams: { heldReply: buildHeldReply(world, kind) } });

    const summary = await service.tick();

    assert.deepEqual(
      summary,
      { scanned: 1, paused: 0, absent: 0, replied: 1, withheld: 0 },
      `${kind}: the turn is answered`,
    );
    // Neither kind is a question about the appointment, so the port is never called and nothing is read.
    assert.deepEqual(world.appointmentReads, [], `${kind}: no appointment was read`);
    assert.equal(world.log.includes('appointment'), false, `${kind}: the port was never called`);
    // The decline is this app's fixed guarded copy, which offers an adviser and requests nothing; a reply is
    // published as the model wrote it.
    assert.deepEqual(
      world.publishedTexts,
      [kind === 'declined_change' ? BOOKING_CHANGE_DECLINED_TEXT : 'Synthetic reply from the local fixture.'],
      `${kind}: the copy that is published`,
    );
  }
});

test('a revision or a proof deadline that moves while the fields are reviewed stops the draft', async () => {
  for (const moves of ['revision', 'deadline'] as const) {
    const world = await heldWorld(moves);
    // The drifted instant is still inside the receipt, the credential, the conversation and the case: what
    // moved is the rule the view was projected under — the guard revision, or the proof's own window.
    if (moves === 'deadline') world.scopeExpiresAt = now(90);

    const { service } = harness({ world, seams: { heldReply: buildHeldReply(world) } });
    const summary = await service.tick();

    assert.deepEqual(
      summary,
      { scanned: 1, paused: 1, absent: 0, replied: 0, withheld: 0 },
      `${moves}: the continuation pauses instead of drafting`,
    );
    assert.equal(world.views.length, 0, `${moves}: the model was never handed a view`);
    assert.equal(world.log.includes('model'), false, `${moves}: no draft was asked for`);
    assert.equal(world.replies.length, 0, `${moves}: nothing was published`);
    assert.equal(world.stamps.length, 0, `${moves}: nothing was stamped`);
    // Nothing was written and nothing was closed: the continuation is due again for a pass that reads the
    // queue as it then stands, and the held link and turn are still this turn's.
    assert.equal(world.continuations[0]?.state, 'queued');
    assert.equal(world.held, true);
    assert.equal(world.turnOpen, true);

    const reviewed = world.log.lastIndexOf('revision');
    if (moves === 'revision') {
      // The guard's revision moved after the projected one was read, so the fenced re-read is what refuses.
      assert.equal(world.revision, 2);
      assert.ok(world.log.indexOf('guard:fence', reviewed) > reviewed);
    } else {
      // The proof's own deadline closed before the revision fence was taken, so the scope read is the last
      // thing this pass saw.
      assert.equal(world.log.indexOf('guard:fence', reviewed), -1);
      assert.ok(world.log.indexOf('proof:readScope', reviewed) > reviewed);
    }
  }
});

test('more than two pages of paused rows are bounded per pass and the turn behind them runs once', async () => {
  const world = await heldWorld();
  seedPausedContinuations(world);
  const { service } = harness({ world, seams: { heldReply: buildHeldReply(world) } });

  // The page is bounded and the rows in it are the oldest due work: the held turn is behind two full pages,
  // so the first pass cannot reach it, and every row it could not run is re-scheduled out of its way.
  const first = await service.tick();
  assert.deepEqual(first, { scanned: 16, paused: 16, absent: 0, replied: 0, withheld: 0 });
  assert.equal(world.replies.length, 0);
  assert.equal(world.continuations[0]?.state, 'queued');
  // Each paused row carries the next generation and a later due instant, derived from the count it already
  // carried: this is a persisted schedule, not a pass that will read the same page again.
  const paused = world.continuations.slice(1, 17);
  for (const row of paused) {
    assert.equal(row.state, 'queued');
    assert.equal(row.attemptCount, 3);
    assert.equal(row.scheduleVersion, 3);
    assert.ok((row.dueAt?.getTime() ?? 0) > now(60).getTime(), 'the paused row is not due at this instant');
  }
  // Sixteen moves, in one total order, each naming the generation the page read and the count it commits.
  assert.deepEqual(
    world.schedules.map((entry) => [entry.expectedScheduleVersion, entry.attemptCount]),
    Array.from({ length: 16 }, () => [2, 3]),
  );

  // The second and third passes: 16 more, then the last eight rows together with the held turn, whose
  // proof completed and whose queue row is due. Progress is bounded by the page, not by the queue's length.
  assert.deepEqual(await service.tick(), { scanned: 16, paused: 16, absent: 0, replied: 0, withheld: 0 });
  assert.deepEqual(await service.tick(), { scanned: 9, paused: 8, absent: 0, replied: 1, withheld: 0 });
  assert.equal(world.replies.length, 1, 'the eligible turn published exactly one reply');
  assert.equal(world.continuations[0]?.state, 'completed');
  assert.equal(world.continuations[0]?.dueAt, null, 'a finished continuation carries no schedule');

  // A restart of the process: the same queue, read by a service that never saw the passes above. Nothing is
  // due at this instant, so nothing runs and nothing is published a second time.
  const restarted = harness({ world, seams: { heldReply: buildHeldReply(world) } });
  assert.deepEqual(await restarted.service.tick(), { scanned: 0, paused: 0, absent: 0, replied: 0, withheld: 0 });
  assert.equal(world.replies.length, 1);

  // Their own schedules bring the paused rows back, one bounded page at a time, and the finished turn stays
  // finished: the queue advances without ever re-running what it already published.
  world.setClock(now(130));
  assert.deepEqual(await restarted.service.tick(), { scanned: 16, paused: 16, absent: 0, replied: 0, withheld: 0 });
  assert.equal(world.replies.length, 1);
  assert.equal(world.continuations[0]?.state, 'completed');
});

test('an authorized rebind makes the paused queued turn immediately eligible and it publishes once', async () => {
  const world = await heldWorld('revision');
  seedPausedContinuations(world);
  const { service } = harness({ world, seams: { heldReply: buildHeldReply(world) } });

  // The pass reaches only the oldest paused page; the held turn's own schedule is untouched by that.
  assert.deepEqual(await service.tick(), { scanned: 16, paused: 16, absent: 0, replied: 0, withheld: 0 });
  const heldBefore = world.continuations[0];
  assert.equal(heldBefore?.state, 'queued');
  assert.equal(heldBefore?.scheduleVersion, 0);
  assert.equal(heldBefore?.dueAt?.getTime(), now(60).getTime());

  // One pass that reaches the held turn, with the revision moving under its projection: the pause is
  // written against the generation this pass read, so the row is postponed by its own bounded schedule.
  const movedPast = await service.tick();
  assert.deepEqual(movedPast, { scanned: 16, paused: 16, absent: 0, replied: 0, withheld: 0 });
  const pausedAt = await service.tick();
  assert.deepEqual(pausedAt, { scanned: 9, paused: 9, absent: 0, replied: 0, withheld: 0 });
  const heldPaused = world.continuations[0];
  assert.equal(heldPaused?.state, 'queued', 'a paused turn is still queued work');
  assert.equal(heldPaused?.scheduleVersion, 1);
  assert.equal(heldPaused?.attemptCount, 1);
  assert.ok((heldPaused?.dueAt?.getTime() ?? 0) > now(60).getTime(), 'the pause is a later instant');
  assert.equal(world.replies.length, 0);
  // A pass at the same instant reads nothing: the row's own schedule is what decides when it is read.
  assert.deepEqual(await service.tick(), { scanned: 0, paused: 0, absent: 0, replied: 0, withheld: 0 });

  // The explicit authorized rebind, in the retry's own transaction: the queued continuation of exactly this
  // `(C, M)` becomes due at the retry's instant again and its counted pauses reset — and the generation
  // advances, so a pause derived from the paused state can no longer be written over it.
  const scope = transactionScope(world);
  const moved = await scope.proof.reauthorizeContinuation({
    companyId: COMPANY_A,
    conversationId: CONVERSATION_ID,
    clientMessageId: CLIENT_MESSAGE_ID,
    at: now(60),
  });
  assert.equal(moved, 1, 'exactly the held turn of this admission was reauthorized');
  const rebound = world.continuations[0];
  assert.equal(rebound?.scheduleVersion, 2);
  assert.equal(rebound?.attemptCount, 0);
  assert.equal(rebound?.dueAt?.getTime(), now(60).getTime(), 'immediately eligible, not after a backoff');
  // The stale pause the earlier pass derived is refused by the generation it named.
  const stalePause = await scope.proof.pauseContinuation({
    companyId: COMPANY_A,
    conversationId: CONVERSATION_ID,
    clientMessageId: CLIENT_MESSAGE_ID,
    challengeAlias: CHALLENGE_ALIAS,
    expectedScheduleVersion: 1,
    attemptCount: 2,
    dueAt: now(200),
  });
  assert.equal(stalePause, null);
  assert.equal(world.continuations[0]?.dueAt?.getTime(), now(60).getTime());

  // The very next pass runs it, and the reply is this turn's once.
  assert.deepEqual(await service.tick(), { scanned: 1, paused: 0, absent: 0, replied: 1, withheld: 0 });
  assert.equal(world.replies.length, 1);
  assert.equal(world.continuations[0]?.state, 'completed');
  // A restart publishes nothing more, and the pause the rebind replaced is nowhere in the queue.
  const restarted = harness({ world, seams: { heldReply: buildHeldReply(world) } });
  assert.deepEqual(await restarted.service.tick(), { scanned: 0, paused: 0, absent: 0, replied: 0, withheld: 0 });
  assert.equal(world.replies.length, 1);
});
