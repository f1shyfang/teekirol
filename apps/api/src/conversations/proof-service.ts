/**
 * The application-only proof path of one issued Conversations challenge.
 *
 * This is the phase's whole surface and it mounts no route: three operations on real committed state,
 * and the trusted seams a fixture acceptance run uses to stop a process at the instants that matter.
 *
 *  1. `submit` — one offered code, one counted slot, one provider check, one immutable verdict. The
 *     order is the approved one and it is structural: a short preflight that only *reads* resolves
 *     the authenticated tuple and the conversation's private address and releases its locks; the
 *     composition's existing `withChatSession` is taken on that stored address, outside every row
 *     transaction; one short transaction re-reads the binding, the case and its origin, the held `M`,
 *     the active issuance intent and the trusted target, registers the proof scope if this challenge
 *     predates it, and then reserves the single counted slot; the provider check runs with no row
 *     transaction open; and a second short transaction settles the slot with its verdict and — on a
 *     match — the outstanding completion the app owes. The offered code is compared once, in the
 *     fixture connector, and is never stored, hashed, logged, retried or re-sent by this service.
 *  2. `retry` — the bodyless exact retry of one submission. It presents no proof at all. It resolves
 *     the challenge from its persisted scope and answers from the persisted verdict, rechecking the
 *     same owner, the current verify authority, the case, the origin and the effective deadline; it
 *     does not need the live occupied hold, so a settled verdict still answers after its slot was
 *     released. Its only provider operation is the connector's read-only result lookup, and it is the
 *     recovery entry for a counted slot whose own result committed but whose settlement did not: the
 *     exact slot is read by one short transaction, reconciled from the provider's own record by its
 *     own correlation with no row lock held, and settled by a second short transaction that re-proves
 *     every authority. A slot with no result stays unresolved before its deadline and is retired
 *     without a grant at it. No proof is presented and no check is invoked here.
 *  3. `complete` — the completer. Under the same session lock, in one transaction, it re-reads the
 *     exact grant (`grantedAt`, the success reference, the slot and the tuple), links the exact
 *     channel the challenge was delivered on, appends the deterministic `identity_verified` event
 *     with an exact replay comparison, marks the completion exactly once and enqueues the one durable
 *     held continuation. It repairs history even for a grant that has already expired, and then
 *     retires the continuation it queued instead of permitting a later effect. Current issuance,
 *     target and guard policy decide only whether that continuation may run; they never decide
 *     whether the history may be written.
 *  4. `repair` — the same completion on the app's own durable facts: one bounded internal pass over
 *     the completions still outstanding, under the same session lock and the same transaction. It
 *     presents no credential and names no public submission identity — the completion's own tenant,
 *     challenge, submission reference, slot and grant instant are the whole key — and it repairs the
 *     history of a grant that is no longer live in exactly the way `complete` does.
 *
 *  5. `tick` — one bounded pass over the queued continuations this phase can already authorize. Each
 *     candidate is decided on its own rows under the conversation's session lock. With no held-reply seam
 *     composed nothing runs and every candidate stays `queued` with a bounded reason; with one composed,
 *     the turn's admitted text *and* the case's request summary are each re-checked under the revision in
 *     force, under their own stable field keys, the whole authority and the exact prepared binding are
 *     demanded once more in a last short transaction immediately before the draft, one safe view is
 *     drafted by the model port with no transaction open, and the reply is published — guarded, stamped
 *     as this conversation's model turn, its continuation finished and its held link and turn released —
 *     in one later transaction that proves the same authority, the same proof and the same revision again
 *     at a fresh instant. The legacy model gateway, a booking mutation, a proposal and a placeholder
 *     outcome are never reached. The one transfer this path can make is the customer's own request for an
 *     adviser: a `request_handoff` draft is written by the ordinary handoff intake in that same fenced
 *     transaction and answered with the app's fixed sentence about the queue item it left — never with
 *     the model's own text, and never unless the queue item and its answer commit together.
 *
 * A terminal verdict — `locked` when the last allowed attempt mismatched, `expired` when the check
 * crossed the deadline — withholds in the same transaction that records it: the intent is terminated
 * at its own stage, the withheld event and the released occupied turn commit with the verdict, and no
 * implicit renewal is left behind. Everything else leaves the turn exactly where it was.
 *
 * A refused draft — the guard withholding the reply, or a model answering with nothing publishable — is
 * the definite omission of the held turn: the turn is withheld terminally with its audit, released, and its
 * continuation retired, and neither the refused body nor the platform's own fixed substitution becomes
 * customer copy. The platform's fallback is written by the platform, so it is never stored or stamped as
 * this conversation's model turn; nothing with an unknown producer is indexed.
 *
 * Verify-only authority is what this path needs. A credential that holds `conversations_verify`
 * settles and repairs its own exact proof and reads its own verdict, including after the receipt's
 * admitting kid was revoked: no scope is ever borrowed or unioned, and no answer here grants a
 * transcript, a model invocation or a transfer.
 */
import { deterministicUuid } from '@teekirol/integrations';
import {
  type ApiProofVerdict,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type ContinuationCandidate,
  type ExpiredReservationCandidate,
  type IntakeConversation,
  type IntakeKid,
  type IntakePrincipal,
  type IntakeReceipt,
  type IssuanceIntent,
  type OutstandingCompletionCandidate,
  type ProofSubmissionState,
} from '@teekirol/db';
import { CONTRACT_VERSION } from '@teekirol/shared-types';

import type { ResourceDirectoryPort } from '../cases/ports.js';
import {
  storedProducer,
  type TranscriptPublication,
} from '../guardrails/transcript-writer.js';
import {
  HandoffIntakeService,
  type ConversationHandoffOutcome,
} from '../handoffs/handoff-intake.service.js';
import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
import type { BookingFactOutcome, BookingFactPort } from './booking-appointment.js';
import { readConversationCaseAuthority } from './case-read-authority.js';
import type {
  FixtureProofCheckCommand,
  FixtureProofCheckResult,
  FixtureProofConnector,
} from './fixture-proof.js';
import { handoffReplyCopy } from './handoff-copy.js';
import {
  heldReplyFixedCopy,
  heldReplyMessage,
  heldReplyMessageId,
  heldTurnSummaryCandidate,
  HELD_REPLY_CHANNEL,
  type HeldReplyDraft,
  type HeldReplyModelPort,
  type HeldTurnView,
} from './held-reply.js';
import { isCanonicalUuidV4 } from './identifiers.js';
import type { ConversationIssuanceService } from './issuance-service.js';
import { lockedConversationRefusal, lockedGrantRefusal } from './locked-access.js';
import {
  conversationFailure,
  utcIso,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';
import type { ConversationSessionLock } from './ports.js';
import type { TranscriptProjectionPort } from './read-service.js';
import {
  TerminalWithholdingRollback,
  withholdTerminalIntent,
} from './terminal-withholding.js';
import { isLiveReceipt } from './work-processor.js';

/** The one channel this fixture composition serves: the channel a challenge is delivered on. */
const CHANNEL = 'web_chat' as const;

/** The proof credential scope. It is never the send scope and never the read scope. */
const VERIFY_SCOPE = 'conversations_verify' as const;
/** The two halves a held continuation needs before it may reach a model or a publication. */
const READ_SCOPE = 'conversations_read' as const;
const SEND_SCOPE = 'conversations_send' as const;

/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const RETRY_AFTER_SECONDS = 1;

/** The accepted proof: 1–200 UTF-16 units before trimming, and nonblank after it. */
const PROOF_MAX_UNITS = 200;

/** A bounded page of queued continuations, and the bounds of one. */
const DEFAULT_SCAN_LIMIT = 16;
const MAX_SCAN_LIMIT = 64;

/**
 * The bounded schedule one paused continuation is postponed by.
 *
 * A pass that could not run a queued row writes the instant it may be attempted again, derived from the
 * number of pauses that row has already counted: the base doubles with each pause up to a cap, and the
 * cap is the longest any row waits. Both are fixed here rather than configurable, because they are the
 * fairness bound of this queue and not a tuning knob: a row can be retried again within the cap, and no
 * row can be postponed for longer than it.
 */
const CONTINUATION_PAUSE_BASE_MS = 15_000;
const CONTINUATION_PAUSE_MAX_MS = 5 * 60_000;
/** The number of doublings the base is exponentiated by before the cap decides anyway. */
const CONTINUATION_PAUSE_MAX_DOUBLINGS = 16;

/** One whole proof submission: the credential, the subject, the tuple and the offered code. */
export interface ConversationProofSubmitRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id. */
  readonly conversationId: string;
  /** H: the public alias of the challenge this code answers. */
  readonly challengeAlias: string;
  /** S: the public identity of this submission, chosen by the customer. */
  readonly submissionId: string;
  /**
   * The offered code. It is a plain contract field: bounded, compared once and discarded. No layer of
   * this service stores, hashes, logs, duplicates or retries it.
   */
  readonly proof: string;
}

/** The bodyless exact retry of one submission: the same tuple and no proof argument at all. */
export interface ConversationProofRetryRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  readonly conversationId: string;
  readonly challengeAlias: string;
  readonly submissionId: string;
}

/** One settled submission's public answer, exactly as the contract states the 200 outcome. */
export interface ConversationProofVerdictOutcome {
  readonly ok: true;
  readonly kind: 'verdict';
  readonly status: 200;
  readonly conversationId: string;
  readonly challengeAlias: string;
  readonly submissionId: string;
  /**
   * The public verdict. `expired` is only ever the answer of the request whose own check crossed the
   * deadline; every later retry of the same submission is refused instead.
   */
  readonly outcome: 'verified' | 'mismatched' | 'locked' | 'expired';
}

export type ConversationProofOutcome = ConversationProofVerdictOutcome | ConversationFailure;

/** Why a completion could not be written: the rows it read are not the rows that granted it. */
export type ConversationProofPause =
  /** This exact `(C, M, H)` has no completion at all. */
  | 'completion_absent'
  /** The completion was retired: it grants nothing, and no history is invented for it. */
  | 'completion_retired'
  /** The challenge's record, its success reference or its instant is not the one the completion names. */
  | 'verification_mismatch'
  /** The case's linked channel does not carry this verification, so the link is not this grant's. */
  | 'link_mismatch'
  /** The case this grant belongs to is not this composition's proven Conversations case. */
  | 'case_unproven'
  /** The deterministic `identity_verified` event id is held by a different event. */
  | 'audit_conflict'
  /** This composition's audit namespace cannot append exactly, so nothing is claimed. */
  | 'audit_unavailable'
  /** The completion moved under the lock this pass holds. */
  | 'completion_conflict'
  /** The binding this pass re-read is not the tuple the completion was granted for. */
  | 'binding_changed'
  /** No principal or kid of this tuple: nothing can be authorized at all. */
  | 'credential_not_found';

/** What one completion settled to. */
export type ConversationProofCompletionOutcome =
  | {
      readonly ok: true;
      readonly kind: 'completed';
      readonly conversationId: string;
      readonly challengeAlias: string;
      readonly submissionId: string;
      readonly caseId: string;
      /** True when this call committed the completion, false when it already stood. */
      readonly completed: boolean;
      /** True when a queued continuation is waiting on the work a later phase performs. */
      readonly continuationQueued: boolean;
    }
  | {
      readonly ok: true;
      readonly kind: 'paused';
      readonly conversationId: string;
      readonly challengeAlias: string;
      readonly submissionId: string;
      readonly reason: ConversationProofPause;
    }
  | ConversationFailure;

/** Why a queued continuation did not run. Nothing is written on any of these. */
export type ConversationContinuationPause =
  | 'binding_changed'
  | 'credential_not_found'
  /** The receipt's current bound kid lost the read or the send half of its grant. */
  | 'grant_not_live'
  | 'conversation_not_live'
  | 'receipt_not_live'
  /** The case, its origin, the actor, the resource or the registered contact moved. */
  | 'case_unproven'
  | 'continuation_retired'
  | 'completion_outstanding'
  /**
   * A pass re-scheduled this exact row while this one was deciding it, so the schedule this pass read is
   * no longer the row's own. Nothing is dispatched and nothing is written: the row's newer schedule is the
   * one that stands, and the pass that wrote it owns the next attempt.
   */
  | 'schedule_moved'
  /**
   * The row's own bounded schedule has not come round at this pass's instant. It is not due yet, so it is
   * left exactly as it stands for the pass its schedule names.
   */
  | 'schedule_pending'
  /**
   * The exact hold this grant was earned on was released terminally — the challenge's intent was
   * expired, withheld or locked. Nothing may run for a window that has closed, so the queued
   * continuation is retired by the pass that finds it instead of being left looking executable.
   */
  | 'hold_released'
  /**
   * The guarded projection a held turn resumes through — authorized case-derived model input and its
   * reply publication — does not exist on this checkpoint. The continuation stays queued rather than
   * being run through the legacy gateway, a booking mutation or a placeholder outcome.
   */
  | 'projection_unavailable'
  /**
   * The injected model port could not answer. A provider or local-model outage is not a decision: no row is
   * written, nothing is withheld for it, and the continuation stays queued for a pass that can draft.
   */
  | 'model_unavailable'
  /**
   * The proof this continuation was earned on is no longer live at the instant the reply would be written:
   * its scope is gone, it names another verification, or the policy-limited deadline it was issued under has
   * passed. Nothing is published under a lapsed proof, and nothing is withheld for it either — the
   * continuation stays queued for a pass that finds the proof live, and a window that ended terminally is
   * retired by `hold_released` instead.
   */
  | 'proof_not_live'
  /**
   * The guard revision published while the reply was being drafted, or while its view was projected. The
   * view was projected under one revision and would be published under another, so it is discarded and
   * the continuation stays queued for a pass that projects it again.
   */
  | 'revision_drift'
  /**
   * A current-revision re-check of the held turn's stored text, or of the case summary its view would also
   * carry, could not decide — the guard's own projection is unavailable, or the revision in force could not
   * be read after the projection. Nothing is published from text nobody could re-check, and the turn stays
   * queued rather than being withheld for an outage.
   */
  | 'transcript_unavailable';

/** Why a held turn was closed without a reply. It is the definite omission of this path. */
export type HeldReplyWithholding =
  /** The stored text is no longer allowed under the revision in force: a terminal, audited withholding. */
  | 'transcript_withheld'
  /** The guard refused the drafted reply, or the draft was not publishable at all. */
  | 'reply_omitted';

/**
 * The held-turn reply seam, or nothing.
 *
 * It is one programmatic option: the injected model port, the composition's guarded writer, the
 * current-revision re-check of stored text and the trusted directory the case authority is proved
 * against. Nothing here opens a transport, reads the legacy gateway, holds a store of its own or carries
 * credentials — a candidate is only ever handed a view this service has already proved.
 */
export interface ConversationHeldReplySeam {
  /** The local-only typed model port: one proved view in, one bounded draft out. */
  readonly model: HeldReplyModelPort;
  /**
   * The composition's guarded transcript publication.
   *
   * The reply's decision commits inside the same transaction as the row, the transcript stamp, the
   * finished continuation and the released held turn, exactly as the challenge prompt's does.
   */
  readonly publication: TranscriptPublication;
  /** The current-revision re-check of one stored message, the same port the attached read uses. */
  readonly projection: TranscriptProjectionPort;
  /** The real trusted directory the shared case read authority is decided against. */
  readonly directory: ResourceDirectoryPort;
  /**
   * The read-only appointment port, or null.
   *
   * It is handed only the scope the case authority proved — this company, this case and the exact internal
   * resource reference that record was scoped to — and it answers with the minimum allowlisted fact or
   * with a definite withholding. It is read only for a `booking_status` draft, and only after it: the model
   * is asked first and is never handed a fact, and the port is called under an authority proved again for
   * that read. Its own outcome is what the app's `booking_status` copy is rendered from; absent, no schedule
   * can be confirmed and the answer says so.
   */
  readonly bookingFacts?: BookingFactPort | null;
}

/** The rows a held resume is decided on, or the settled answer that it may not run. */
type HeldResumeLock =
  | {
      readonly kind: 'locked';
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
      readonly receipt: IntakeReceipt;
      readonly intent: IssuanceIntent;
    }
  | { readonly kind: 'settled'; readonly outcome: ConversationContinuationOutcome };

/**
 * The facts one held turn is projected from, with the identities publication has to re-prove.
 *
 * `text` and `requestSummaryCandidate` are both *undecided*: they are the stored strings this transaction
 * read, not materialized fields. Each one is decided afterwards, outside every transaction, by its own
 * current-revision guard review under its own stable field key — the held message under its message key and
 * the case summary under its case key. Neither may ever reach a model, or a reply, as it stands here.
 * Everything else is what the publication half compares against, so a draft is only ever published for the
 * exact rows it was written for.
 */
interface PreparedHeldTurn {
  readonly caseId: string;
  readonly messageId: string;
  readonly requestedAt: string;
  readonly text: string;
  /** The bounded stored summary text still to be reviewed, or null when the case carries none. */
  readonly requestSummaryCandidate: string | null;
  /** The guard revision the view is projected under; publication must still be at it. */
  readonly revision: number;
  readonly verificationId: string;
  readonly intentId: string;
  readonly kidId: string;
  /**
   * The exact internal resource reference the view's own authority proved.
   *
   * It is not projected anywhere: the dispatch and publication halves compare the live authority against
   * it, so the appointment read and the sentence rendered from it are always about the resource this view
   * was projected for and never about one whose scope moved while a model ran.
   */
  readonly resourceId: string;
}

/** What the projection half produced: the view to draft from, or the answer that nothing may run. */
type PreparedContinuation =
  | { readonly kind: 'prepared'; readonly held: PreparedHeldTurn }
  | { readonly kind: 'settled'; readonly outcome: ConversationContinuationOutcome };

export type ConversationContinuationOutcome =
  | {
      readonly ok: true;
      readonly kind: 'paused';
      readonly conversationId: string;
      readonly challengeAlias: string;
      readonly reason: ConversationContinuationPause;
    }
  | { readonly ok: true; readonly kind: 'absent'; readonly conversationId: string }
  /** The held turn's final reply was published, stamped and finished under this continuation. */
  | {
      readonly ok: true;
      readonly kind: 'replied';
      readonly conversationId: string;
      readonly challengeAlias: string;
      readonly messageId: string;
    }
  /** The held turn was closed without a reply: an audited terminal withholding, not a pause. */
  | {
      readonly ok: true;
      readonly kind: 'withheld';
      readonly conversationId: string;
      readonly challengeAlias: string;
      readonly reason: HeldReplyWithholding;
    };

/**
 * The bounded result of one continuation pass.
 *
 * `replied` counts the held turns whose final reply committed in this pass, `withheld` those the pass
 * closed without one, `paused` those it authorized but could not publish, and `absent` the candidates that
 * were gone before it read them. Every counter is a count of this pass's own decisions and none of them
 * names a customer, a body or a credential.
 */
export interface ConversationContinuationSummary {
  readonly scanned: number;
  readonly paused: number;
  readonly absent: number;
  readonly replied: number;
  readonly withheld: number;
}

/**
 * The bounded result of one repair pass over the completions this composition still owes.
 *
 * Every counter names a fact about this pass and nothing about a customer or a credential: `repaired`
 * counts the completions it moved `outstanding -> completed`, `retired` those whose queued continuation
 * it retired because the grant they record is no longer live, `replayed` those that already stood and
 * named no second success, and `paused` those it could not prove and left exactly as they were.
 */
export interface ConversationCompletionRepairSummary {
  readonly scanned: number;
  readonly repaired: number;
  readonly retired: number;
  readonly replayed: number;
  readonly paused: number;
}

/**
 * The bounded result of one caller-free pass over the counted slots that reached their deadline.
 *
 * Every counter names a fact about this pass and nothing about a customer or a credential: `expired`
 * counts the slots it settled with the terminal `expired` verdict and the audited withholding that
 * releases their exact turn, `retired` those whose challenge record was already settled or withdrawn
 * while the slot itself still needed its outcome, `replayed` those another pass had already settled,
 * and `paused` those it could not prove, or that are not yet due, and left exactly as they were.
 */
export interface ConversationProofExpirySummary {
  readonly scanned: number;
  readonly expired: number;
  readonly retired: number;
  readonly replayed: number;
  readonly paused: number;
}

/**
 * The trusted fixture-only seams of one submission, around the real committed stages.
 *
 * `afterReservationCommitted` runs once the counted slot is durable and before the provider is called;
 * `afterCheckObserved` runs once the provider's typed answer exists and before this process settles it;
 * `afterSettlementCommitted` runs once the settlement has committed and before the answer, and its
 * completion, are produced; `beforeCompletionCommit` runs inside the completer's own transaction once
 * every authority has been re-proved, every write of that completion stands and before that transaction
 * returns. A fixture acceptance run uses them to stop one dedicated process at exactly those instants.
 * They are programmatic only — no environment variable selects them — and none can change an answer:
 * the observation is passed through untouched and nothing here is told what to return.
 */
export interface ConversationProofSeams {
  readonly afterReservationCommitted?: (reservation: {
    readonly reservationId: string;
    readonly attemptNumber: number;
    readonly verificationId: string;
    readonly issueKey: string;
  }) => Promise<void>;
  readonly afterCheckObserved?: () => Promise<void>;
  /**
   * Runs once the settlement of a slot has committed its immutable verdict — and, on a match, the
   * outstanding completion it owes — and before this service produces its answer or finishes that
   * completion. A fixture acceptance run stops one dedicated process here to prove that a result
   * committed before the enclosing application service returned is recovered by the exact retry from
   * the persisted verdict alone, and that an outstanding completion survives a restart. It cannot
   * change a verdict: it is handed the settled identity and receives nothing back.
   */
  readonly afterSettlementCommitted?: (settlement: {
    readonly verificationId: string;
    readonly reservationId: string;
    readonly attemptNumber: number;
    readonly result: ApiProofVerdict['result'];
  }) => Promise<void>;
  /**
   * Runs inside the completer's transaction, on the rows it has locked and proved, once every write
   * that completion makes — the link, the deterministic event, the completion's own move and the
   * continuation it queues, or retires — stands, and before the transaction returns. A completion that
   * had already moved `completed` is answered from its own rows and never reaches this instant. A
   * fixture acceptance run stops a dedicated completer here: the exit aborts the transaction, so none
   * of those writes is durable and the completion stays outstanding — the state a crashed completer
   * leaves, which the exact retry repairs. It receives the settled identity and nothing else.
   */
  readonly beforeCompletionCommit?: (completion: {
    readonly verificationId: string;
    readonly reservationId: string;
    readonly attemptNumber: number;
  }) => Promise<void>;
}

export interface ConversationProofServiceOptions extends ConversationProofSeams {
  /** The composition's store: every short proof transaction runs through it. */
  readonly store: ConciergeStore;
  /** The real authenticator: the credential, the `verify` route scope and the subject. */
  readonly authenticator: ConversationAuthenticator;
  /** The real prepared-issuance service, for its case, target and policy judgements. */
  readonly issuance: ConversationIssuanceService;
  /** The conversation's existing session lock, taken outside every row transaction. */
  readonly withChatSession: ConversationSessionLock;
  /** The fixture-only proof port: one check and one read-only result lookup, nothing else. */
  readonly connector: FixtureProofConnector;
  /** The configured company this composition serves: the scope of every transaction and scan. */
  readonly companyId: string;
  /** The configured endpoint part of every candidate's principal. */
  readonly endpoint: string;
  /** At most this many queued continuations per pass, 1–64. */
  readonly scanLimit?: number;
  /**
   * The held-turn reply seam, or absent.
   *
   * Absent leaves the continuation pass exactly as it was on the previous checkpoint: every candidate it
   * can authorize is left `queued` with a bounded reason and no model, publication, booking or placeholder
   * outcome is reached. Present, the pass projects one safe view, drafts a reply with the injected port,
   * proves the authority and revision again and publishes the reply with the transcript stamp, the finished
   * continuation and the released held turn in one commit.
   */
  readonly heldReply?: ConversationHeldReplySeam | null;
  /** The injected server clock: no instant is read from a caller. */
  readonly now?: () => Date;
}

/** The authenticated half of one proof request. */
interface ProofAccess {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly { readonly keyVersion: string; readonly subjectHmac: string }[];
}

/** What the preflight resolved before the session lock is asked for. */
interface ProofPreflight {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  /** The conversation's own private address: the key of its session advisory lock. */
  readonly address: string;
}

/** The exact binding every proof transaction re-reads under the conversation's row locks. */
interface LockedProofBinding {
  readonly principal: IntakePrincipal;
  readonly kid: IntakeKid;
  readonly conversation: IntakeConversation;
  readonly receipt: IntakeReceipt;
  readonly turn: { readonly clientMessageId: string } | null;
}

type LockedBindingResult =
  | { readonly kind: 'locked'; readonly binding: LockedProofBinding }
  | { readonly kind: 'refused'; readonly outcome: ConversationFailure };

/** One counted slot, with the protected handle and the bounds the settlement needs. */
interface ReservedSlot {
  readonly companyId: string;
  readonly verificationId: string;
  readonly caseId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  /** The instant the slot was counted: an observation older than this is not this slot's. */
  readonly reservedAt: Date;
  /**
   * The effective deadline the slot was counted under: the earlier of the lifetime in force then and
   * the deadline the issuance committed. A result realized at or after it is never applied.
   */
  readonly expiresAt: Date;
  readonly handle: string;
}

/**
 * One counted slot a bodyless retry may still recover from the provider's own committed result.
 *
 * Every field is read from the committed rows of the challenge and its slot: the scope the verdict
 * must carry, the opaque correlation of the reservation (the slot's server-generated identity, never
 * client input) and the two instants that bound an observation of it.
 */
interface RecoverableSlot {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  /** The instant the slot was counted: an observation older than this is not this slot's. */
  readonly reservedAt: Date;
  /** The deadline the slot itself was counted under, as the reservation holds it. */
  readonly slotExpiresAt: Date;
  /** The earlier of that deadline and the challenge's persisted one: the window that bounds it. */
  readonly expiresAt: Date;
}

/**
 * The exact counted slot of one challenge, as a settlement and its withholding name it.
 *
 * A reserved slot, a recovered slot and the tuple a settlement writes all answer these five fields, so
 * one shape carries the identity every one of those paths has to agree on.
 */
interface SettledSlot {
  readonly companyId: string;
  readonly verificationId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
}

/** The one trusted observation this port may reconcile a slot from: its own scope and instant. */
interface SlotObservation {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  readonly correlation: string;
  readonly observedAt: Date;
}

/**
 * What an observation of one counted slot has to agree with.
 *
 * Both a freshly counted slot and a slot recovered by a bodyless retry answer these six fields, so one
 * comparison decides whether a provider record is exactly the slot's — for the settlement that follows
 * a check and for the reconciliation that follows a lookup alike. A result realized before the slot was
 * counted, at or after its deadline, or in the future is no observation of it.
 */
interface ObservationBoundSlot {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  readonly reservationId: string;
  /** The instant the slot was counted. */
  readonly reservedAt: Date;
  /** The effective deadline the slot may be settled before. */
  readonly expiresAt: Date;
}

type ReservationDecision =
  | { readonly kind: 'reserved'; readonly slot: ReservedSlot }
  | { readonly kind: 'refused'; readonly outcome: ConversationFailure };

type SettlementDecision =
  | { readonly kind: 'settled'; readonly verdict: ApiProofVerdict }
  | { readonly kind: 'refused'; readonly outcome: ConversationFailure };

type RetryDecision =
  | { readonly kind: 'settled'; readonly verdict: ApiProofVerdict }
  /** This exact submission still holds a counted slot, which its own committed result may settle. */
  | { readonly kind: 'recover'; readonly slot: RecoverableSlot }
  | { readonly kind: 'refused'; readonly outcome: ConversationFailure };

/**
 * Who is asking for one completion, and what they name.
 *
 * A caller presents its verify credential and the exact public `S` it submitted, which is what proves
 * the success it asks to acknowledge is its own. The app's own repair pass presents neither: the
 * completion's durable tenant, challenge, submission reference, slot and grant instant are already the
 * whole key, and no credential is minted and no `S` is guessed to reach them.
 */
type CompletionCaller =
  | {
      readonly kind: 'presented';
      readonly access: ProofAccess;
      readonly submissionId: string;
    }
  | { readonly kind: 'durable' };

type CompletionDecision =
  | {
      readonly kind: 'completed';
      readonly caseId: string;
      readonly completed: boolean;
      readonly continuationQueued: boolean;
      /** True when this pass repaired a grant that is no longer live and retired its continuation. */
      readonly historyOnly: boolean;
    }
  | { readonly kind: 'paused'; readonly reason: ConversationProofPause };

/** What one caller-free deadline pass decided about one counted slot. */
type ExpiryDecision =
  /**
   * The slot left the waiting state with its immutable verdict — `expired` at its deadline, `unknown`
   * when the challenge itself had already moved — and the withholding that belongs to it.
   */
  | { readonly kind: 'settled'; readonly verdict: ApiProofVerdict }
  /** Another pass had already settled this exact slot, or it is no longer waiting. */
  | { readonly kind: 'replayed' }
  /** The pass could not prove the slot or its deadline, or it is not due yet: nothing was written. */
  | { readonly kind: 'paused' };

export class ConversationProofService {
  private readonly store: ConciergeStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly issuance: ConversationIssuanceService;
  private readonly sessionLock: ConversationSessionLock;
  private readonly connector: FixtureProofConnector;
  private readonly companyIdValue: string;
  private readonly endpointValue: string;
  private readonly scanLimit: number;
  private readonly now: () => Date;
  private readonly seams: ConversationProofSeams;
  /** The held-turn reply seam, or null: null leaves every candidate queued, as it was before it existed. */
  private readonly heldReply: ConversationHeldReplySeam | null;

  constructor(options: ConversationProofServiceOptions) {
    if (typeof options.companyId !== 'string' || options.companyId.length === 0) {
      throw new TypeError('the proof service needs the company it serves');
    }
    if (typeof options.endpoint !== 'string' || options.endpoint.length === 0) {
      throw new TypeError('the proof service needs the endpoint it serves');
    }
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.issuance = options.issuance;
    this.sessionLock = options.withChatSession;
    this.connector = options.connector;
    this.companyIdValue = options.companyId;
    this.endpointValue = options.endpoint;
    this.scanLimit = boundedScanLimit(options.scanLimit);
    this.now = options.now ?? (() => new Date());
    this.heldReply = options.heldReply ?? null;
    this.seams = {
      ...(options.afterReservationCommitted === undefined
        ? {}
        : { afterReservationCommitted: options.afterReservationCommitted }),
      ...(options.afterCheckObserved === undefined ? {} : { afterCheckObserved: options.afterCheckObserved }),
      ...(options.afterSettlementCommitted === undefined
        ? {}
        : { afterSettlementCommitted: options.afterSettlementCommitted }),
      ...(options.beforeCompletionCommit === undefined
        ? {}
        : { beforeCompletionCommit: options.beforeCompletionCommit }),
    };
  }

  /**
   * One offered code against one issued challenge.
   *
   * A code-bearing request never answers from a stored verdict: a submission that already holds a slot,
   * in any state, is refused with `409 verification_unavailable`, and the customer repeats the bodyless
   * retry instead. That is what keeps a proof from ever being sent twice.
   */
  async submit(request: ConversationProofSubmitRequest): Promise<ConversationProofOutcome> {
    const shape = shapeFailure(request);
    if (shape !== null) return shape;
    const offered = offeredProof(request.proof);
    if (offered === null) return conversationFailure('invalid_request', 'malformed_proof');

    const authenticated = await this.authenticate(request);
    if (authenticated.ok === false) return authenticated;
    const { access, preflight } = authenticated;

    try {
      return await this.sessionLock(preflight.companyId, preflight.address, async () => {
        const reservation = await this.store.transaction(preflight.companyId, (tx) =>
          this.reserveInTransaction(tx, access, preflight, request),
        );
        if (reservation.kind === 'refused') return reservation.outcome;
        const slot = reservation.slot;

        // The counted slot is durable from here on, and the provider is called with no row
        // transaction open. The correlation is the slot's own server-generated identity: unique to this
        // reservation, unknown to the customer, and never derived from the offered code.
        if (this.seams.afterReservationCommitted !== undefined) {
          await this.seams.afterReservationCommitted({
            reservationId: slot.reservationId,
            attemptNumber: slot.attemptNumber,
            verificationId: slot.verificationId,
            issueKey: slot.issueKey,
          });
        }

        const command: FixtureProofCheckCommand = {
          companyId: slot.companyId,
          verificationId: slot.verificationId,
          issueKey: slot.issueKey,
          expectedHandle: slot.handle,
          correlation: slot.reservationId,
          answer: offered,
          slotDeadline: slot.expiresAt,
        };
        const observed = await this.connector.check(command);

        if (observed.kind === 'unknown') {
          // The provider could not record the call or its verdict. The slot stays counted and
          // unresolved, so a later reconciliation may still settle it; nothing is claimed, and the
          // proof is never resent.
          return conversationFailure('temporarily_unavailable', 'provider_unavailable', {
            retryAfterSeconds: RETRY_AFTER_SECONDS,
          });
        }
        if (this.seams.afterCheckObserved !== undefined) {
          await this.seams.afterCheckObserved();
        }

        // The provider's typed answer is handed on as it is: the settlement decides whether it is an
        // observation of this exact slot, so a refusal and a foreign or out-of-date record are spent
        // without granting anything instead of being read as an outcome the caller transformed.
        const settlement = await this.store.transaction(preflight.companyId, (tx) =>
          this.settleInTransaction(tx, access, preflight, slot, observed),
        );
        if (settlement.kind === 'refused') return settlement.outcome;
        return this.verdictOutcome(access, preflight, request, settlement.verdict, true);
      });
    } catch (error) {
      return this.proofFailure(error);
    }
  }

  /**
   * The bodyless exact retry: no proof argument, and at most one read-only provider lookup.
   *
   * Three stages, and the conversation's session lock is the only thing spanning them. A short
   * transaction resolves the tuple and the submission's own record; when that record is a counted
   * slot still waiting, the provider's read-only lookup is asked — with no row transaction open —
   * whether this exact reservation already has a verdict; and a second short transaction re-reads
   * every authority before it applies one. A slot that has no committed result stays unresolved, and
   * nothing here presents a proof, re-sends an answer or invokes a check.
   */
  async retry(request: ConversationProofRetryRequest): Promise<ConversationProofOutcome> {
    const shape = shapeFailure(request);
    if (shape !== null) return shape;

    const authenticated = await this.authenticate(request);
    if (authenticated.ok === false) return authenticated;
    const { access, preflight } = authenticated;

    try {
      return await this.sessionLock(preflight.companyId, preflight.address, async () => {
        const decided = await this.store.transaction(preflight.companyId, (tx) =>
          this.retryInTransaction(tx, access, preflight, request),
        );
        if (decided.kind === 'refused') return decided.outcome;
        if (decided.kind === 'settled') {
          return this.verdictOutcome(access, preflight, request, decided.verdict, false);
        }
        const recovered = await this.recover(access, preflight, request, decided.slot);
        if (recovered === null) {
          // The slot is still waiting and no committed result can settle it: the customer repeats
          // this same bodyless retry. No slot is taken and no check is invoked again.
          return conversationFailure('temporarily_unavailable', 'verification_pending', {
            retryAfterSeconds: RETRY_AFTER_SECONDS,
          });
        }
        if (recovered.kind === 'refused') return recovered.outcome;
        return this.verdictOutcome(access, preflight, request, recovered.verdict, false);
      });
    } catch (error) {
      return this.proofFailure(error);
    }
  }

  /**
   * The completer on its own: the recovery entry for a settlement whose completion did not commit.
   *
   * It takes the same verify-only credential and the same exact tuple as the retry, and it writes only
   * history — the link, the deterministic event, the completion move and the queued continuation. It
   * grants no read, extends no deadline and resumes no effect. A grant that has already ended is
   * repaired just the same, and the continuation it queues is then retired.
   */
  async complete(request: ConversationProofRetryRequest): Promise<ConversationProofCompletionOutcome> {
    const shape = shapeFailure(request);
    if (shape !== null) return shape;

    const authenticated = await this.authenticate(request);
    if (authenticated.ok === false) return authenticated;
    const { access, preflight } = authenticated;
    const caller: CompletionCaller = {
      kind: 'presented',
      access,
      submissionId: request.submissionId,
    };

    try {
      const decided = await this.sessionLock(preflight.companyId, preflight.address, () =>
        this.runCompletion(caller, preflight, request.challengeAlias),
      );
      return completionOutcome(preflight, request, decided);
    } catch (error) {
      return this.completionFailed(preflight, request, error);
    }
  }

  /**
   * One bounded pass over the completions this composition still owes its own history.
   *
   * The scan takes no lock and decides nothing; every candidate is then re-proved and repaired in a
   * short transaction of its own, under its conversation's session lock, from the durable facts the
   * settlement wrote: the tenant, the challenge, the submission reference, the slot and the grant
   * instant. It presents no credential and derives no public identity, so a completion is only ever
   * repaired for the conversation that earned it and never by guessing what a customer submitted.
   *
   * It is the same completion `complete` writes, and it is deliberately not a second implementation:
   * a grant that is no longer live has its exact history recorded and the continuation it queues
   * retired, so no effect runs for a window that has closed.
   */
  async repair(): Promise<ConversationCompletionRepairSummary> {
    const candidates = await this.store.transaction(this.companyIdValue, (tx) =>
      tx.proof.readOutstandingCompletions({ companyId: this.companyIdValue, limit: this.scanLimit }),
    );
    let repaired = 0;
    let retired = 0;
    let replayed = 0;
    let paused = 0;
    for (const candidate of candidates) {
      // A pass never dies on one candidate: a race or a seam failure is one more paused row, which the
      // next pass reads as it then stands.
      const decided = await this.repairOne(candidate).catch(() => null);
      if (decided === null || decided.kind === 'paused') {
        paused += 1;
        continue;
      }
      if (decided.completed) repaired += 1;
      else replayed += 1;
      if (decided.historyOnly) retired += 1;
    }
    return { scanned: candidates.length, repaired, retired, replayed, paused };
  }

  /** One outstanding completion, repaired under its own conversation's session lock. */
  private async repairOne(candidate: OutstandingCompletionCandidate): Promise<CompletionDecision> {
    const preflight: ProofPreflight = {
      companyId: candidate.companyId,
      principalId: candidate.principalId,
      ownerId: candidate.ownerId,
      conversationId: candidate.conversationId,
      address: candidate.address,
    };
    return this.sessionLock(candidate.companyId, candidate.address, () =>
      this.runCompletion({ kind: 'durable' }, preflight, candidate.challengeAlias),
    );
  }

  /**
   * One bounded caller-free pass over the counted slots that reached their own deadline.
   *
   * A counted slot is the app's own recorded attempt, and the exact retry of the submission that took
   * it is the path that settles it. When that caller never comes back, nothing may leave the slot —
   * or the turn it holds — waiting forever: at the slot's canonical deadline this pass retires it
   * with the terminal verdict the open path would have written, which is the `expired` settlement and
   * the audited withholding that releases exactly the turn it occupied.
   *
   * The scan takes no lock, presents no credential, names no public submission identity and calls no
   * provider. Every candidate is then re-proved in a short transaction of its own, under its
   * conversation's session lock, from the durable facts the scan read: the tenant, `C`, `M`, `H`, the
   * slot, the issuance intent and the canonical deadline. Nothing here grants anything, extends a
   * deadline or asks the provider for a result: a slot that reached its deadline can no longer be
   * answered, so there is nothing left to look up.
   */
  async expire(): Promise<ConversationProofExpirySummary> {
    const candidates = await this.store.transaction(this.companyIdValue, (tx) =>
      tx.proof.readExpiredReservations({
        companyId: this.companyIdValue,
        at: this.now(),
        limit: this.scanLimit,
      }),
    );
    let expired = 0;
    let retired = 0;
    let replayed = 0;
    let paused = 0;
    for (const candidate of candidates) {
      // A pass never dies on one candidate: a race or a failure is one more paused row, which the
      // next pass reads as it then stands.
      const decided = await this.expireOne(candidate).catch(() => null);
      if (decided === null || decided.kind === 'paused') {
        paused += 1;
        continue;
      }
      if (decided.kind === 'replayed') {
        replayed += 1;
        continue;
      }
      if (decided.verdict.result === 'expired') expired += 1;
      else retired += 1;
    }
    return { scanned: candidates.length, expired, retired, replayed, paused };
  }

  /** One due counted slot, retired under its own conversation's session lock. */
  private async expireOne(candidate: ExpiredReservationCandidate): Promise<ExpiryDecision> {
    const preflight: ProofPreflight = {
      companyId: candidate.companyId,
      principalId: candidate.principalId,
      ownerId: candidate.ownerId,
      conversationId: candidate.conversationId,
      address: candidate.address,
    };
    return this.sessionLock(candidate.companyId, candidate.address, () =>
      this.store.transaction(candidate.companyId, (tx) =>
        this.expiryInTransaction(tx, preflight, candidate),
      ),
    );
  }

  /**
   * The retirement of one counted slot that reached its deadline, under the rows it must re-prove.
   *
   * The order is the one every writer of this challenge already takes: the conversation `C` through
   * its own tenant tuple and private address, the challenge's case anchor, its origin, the case and
   * the issuance intent it was issued on, then the challenge and its slot as the settlement locks
   * them. The exact waiting slot is re-read by the reservation the scan named, its counted instant and
   * attempt number have to be the ones the scan read, and the canonical deadline — the earlier of the
   * slot's own counted deadline and the deadline the issuance committed — has to have passed at this
   * instant. Only then is the slot settled, with the `unknown` outcome the closed window produces, and
   * the withholding that releases its exact turn commits with it.
   *
   * The revision in force now is passed to the settlement as its fence whenever it is readable, so the
   * store applies the tighter of the stored and the current deadline, exactly as the two caller-bound
   * settlement paths do. An unreadable revision is not a reason to leave a slot waiting: at or after
   * the immutable deadline nothing could be applied to it anyway, so the settlement is written without
   * that fence and the slot still ends. Before that instant, an unreadable revision pauses the row.
   *
   * A challenge whose own record or intent has already moved is still spent honestly: the settlement
   * records `unknown` against the exact slot and the withholding that belongs to a terminal intent is
   * already the one another pass committed.
   */
  private async expiryInTransaction(
    tx: ConciergeTransactionScope,
    preflight: ProofPreflight,
    candidate: ExpiredReservationCandidate,
  ): Promise<ExpiryDecision> {
    const companyId = preflight.companyId;

    // `C` itself, through the durable tuple the scan read: a conversation that moved is a binding
    // change, and nothing is written for a row this transaction cannot hold.
    const conversation = await this.durableConversation(tx, preflight);
    if (conversation === null || conversation.caseId !== candidate.caseId) return { kind: 'paused' };

    const challenge = await tx.proof.resolveChallenge({
      companyId,
      conversationId: preflight.conversationId,
      challengeAlias: candidate.challengeAlias,
    });
    if (
      challenge === null ||
      challenge.verificationId !== candidate.verificationId ||
      challenge.issueKey !== candidate.issueKey ||
      challenge.caseId !== candidate.caseId ||
      challenge.clientMessageId !== candidate.clientMessageId
    ) {
      return { kind: 'paused' };
    }

    // The exact counted slot, re-read under the rows above: it has to still be waiting, and it has to
    // be the slot the scan named — same reservation, same numbered attempt, same counted instant.
    const slot = await tx.proof.readPendingReservation({
      companyId,
      verificationId: candidate.verificationId,
      reservationId: candidate.reservationId,
    });
    if (slot === null) return { kind: 'replayed' };
    if (
      slot.reservationId !== candidate.reservationId ||
      slot.attemptNumber !== candidate.attemptNumber ||
      slot.reservedAt.getTime() !== candidate.reservedAt.getTime()
    ) {
      return { kind: 'paused' };
    }

    const deadline = Math.min(
      challenge.expiresAt.getTime(),
      slot.slotExpiresAt.getTime(),
      candidate.expiresAt.getTime(),
    );

    // The case anchor, its origin, the case and the issuance intent, locked in the order every writer
    // uses, before the challenge and its slot are touched. The intent is re-read so the withholding
    // below terminates the hold this challenge was actually issued on.
    const target = await this.lockChallengeTarget(tx, candidate);
    if (target === null || target.intentId !== candidate.intentId) return { kind: 'paused' };

    // The revision in force now is the settlement's fence whenever it is readable, so the store
    // applies the tighter of the stored and the current deadline. An unreadable revision does not
    // leave the slot waiting: the immutable deadline above has already passed, so nothing could be
    // applied to this slot and it is retired without that fence.
    const policy = await this.issuance.currentPolicyInTransaction(tx, companyId);

    // The instant is sampled after every read above — the locks and the revision alike — so a row
    // that reached its deadline while this pass waited is retired and one that has not is left
    // exactly as it stands. It is never sampled twice: the settlement and the withholding it commits
    // quote this one instant.
    const at = this.now();
    if (!Number.isFinite(deadline) || at.getTime() < deadline) return { kind: 'paused' };

    const settled = await tx.verifications.settleApiAttempt({
      companyId,
      verificationId: candidate.verificationId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      challengeAlias: candidate.challengeAlias,
      reservationId: candidate.reservationId,
      outcome: 'unknown',
      completedAt: utcIso(at),
      ...(policy.kind === 'available'
        ? { fence: { lifetimeSeconds: policy.policy.lifetimeSeconds } }
        : {}),
    });

    switch (settled.kind) {
      case 'settled':
      case 'recorded':
      case 'superseded':
        await this.withholdInTransaction(tx, target, candidate, settled.verdict, at);
        return { kind: 'settled', verdict: settled.verdict };
      case 'stale_reservation':
        return { kind: 'replayed' };
      case 'scope_mismatch':
      case 'not_found':
        return { kind: 'paused' };
    }
  }

  /**
   * One bounded, fair pass over the queued continuations, with the authority each one needs re-read.
   *
   * The page is the one the queue's own schedule makes due at this pass's single sampled instant, in a
   * total order: the row that has been waiting longest for an attempt goes first, and the row's identity
   * decides inside one instant. The scan takes no lock and decides nothing, and its transaction ends
   * before any session lock is waited for: the candidates it names are only candidates, and each one is
   * decided in short transactions of its own under its conversation's session lock.
   *
   * A candidate that could not run is not left where it stood. It is re-scheduled — a short transaction of
   * its own, compare-and-set against the generation this pass read — so it leaves the page until its own
   * bounded instant comes round and the work behind it is read by the next pass. That is the whole
   * fairness of this queue: it is bounded per pass, it advances by persisted due instants, and it never
   * needs a scan that walks past the same oldest rows forever. A schedule move that loses its
   * compare-and-set wrote nothing, which is the correct answer: another pass, an explicit authorized
   * rebind or a terminal move already decided that row.
   *
   * The pass reports what its decisions were: a published reply, a terminal withholding, one more paused
   * row or a candidate that was gone. Running a candidate through the legacy model gateway, a booking
   * mutation or a placeholder outcome is exactly what this service must not do, and nothing here reaches
   * any of them.
   */
  async tick(): Promise<ConversationContinuationSummary> {
    const at = this.now();
    const candidates = await this.store.transaction(this.companyIdValue, (tx) =>
      tx.proof.readDueContinuations({ companyId: this.companyIdValue, at, limit: this.scanLimit }),
    );
    let paused = 0;
    let absent = 0;
    let replied = 0;
    let withheld = 0;
    for (const candidate of candidates) {
      // A pass never dies on one candidate: a race or a seam failure is one more paused row, whose own
      // schedule is moved out of this pass's way exactly like an ordinary pause.
      const outcome = await this.advance(candidate).catch(() => null);
      if (outcome === null || outcome.kind === 'paused') {
        paused += 1;
        await this.pause(candidate).catch(() => null);
      } else if (outcome.kind === 'absent') absent += 1;
      else if (outcome.kind === 'replied') replied += 1;
      else withheld += 1;
    }
    return { scanned: candidates.length, paused, absent, replied, withheld };
  }

  /**
   * Re-schedule one candidate this pass could not run, against the generation it read.
   *
   * The counted pauses of the row, one more than the candidate carried, cap the wait: the row is due again
   * after the base doubled that many times, and never later than the cap. The move is a compare-and-set on
   * `(state = queued, scheduleVersion = <the candidate's>)`, so it lands only on the row this pass actually
   * read: a row another pass has already re-scheduled, a row an explicit authorized rebind has reset to be
   * immediately eligible, and a row that reached a terminal state all refuse it and nothing is written.
   * The instant is sampled here, after the attempt, so a long attempt is charged against the row rather
   * than against the pass that started it.
   */
  private async pause(candidate: ContinuationCandidate): Promise<void> {
    const attemptCount = candidate.attemptCount + 1;
    const dueAt = continuationPauseDueAt(this.now(), attemptCount);
    await this.store.transaction(candidate.companyId, (tx) =>
      tx.proof.pauseContinuation({
        companyId: candidate.companyId,
        conversationId: candidate.conversationId,
        clientMessageId: candidate.clientMessageId,
        challengeAlias: candidate.challengeAlias,
        expectedScheduleVersion: candidate.scheduleVersion,
        attemptCount,
        dueAt,
      }),
    );
  }

  /**
   * One queued continuation, decided under its conversation's own session lock.
   *
   * Seven steps, and no row transaction is held across the ones that must not share one: a short projection
   * that proves the authority on the rows it locks and reads the turn's stored text and the case's summary as
   * two undecided candidates; the gate's current-revision review of *each* of those fields, with its own
   * stable field key and with no transaction open, because the gate reads the revision in force itself; a
   * re-read of the revision in force after that projection, so a view decided under one revision is never
   * dispatched under another; one more short transaction that re-proves the whole dispatch authority and the
   * exact prepared binding on freshly locked rows, as the last thing before the draft; the model, with no
   * transaction and no lock; a status answer's appointment fact, read outside every transaction through the
   * same check taken once more in a short transaction of its own and only when the draft asked for it; and a
   * last short transaction that proves the same authority, the same proof and the same guard revision again
   * at a fresh instant before it publishes the reply, stamps it, finishes the continuation and releases the
   * exact held link and turn. A view is therefore never handed to a model under an authority, a proof or a
   * revision that lapsed while the fields were reviewed, and a reply never commits under one that lapsed
   * while the draft was written.
   */
  private async advance(candidate: ContinuationCandidate): Promise<ConversationContinuationOutcome> {
    return this.sessionLock(candidate.companyId, candidate.address, async () => {
      // 1. The authority and the rows, in a short transaction that writes nothing.
      const projected = await this.store.transaction(candidate.companyId, (tx) =>
        this.prepareInTransaction(tx, candidate),
      );
      if (projected.kind === 'settled') return projected.outcome;
      const held = projected.held;
      const seam = this.heldReply;
      if (seam === null) return this.pausedContinuation(candidate, 'projection_unavailable');

      // 2a. The held inbound's own field projection, with no row transaction open: the gate's materialized
      // review reads the revision in force itself, so it is never nested inside a transaction of this
      // service. A tightening ends the turn here rather than handing the model text nobody projected.
      let verdict: Awaited<ReturnType<TranscriptProjectionPort['reviewMessage']>>;
      try {
        verdict = await seam.projection.reviewMessage({
          companyId: candidate.companyId,
          caseId: held.caseId,
          conversationId: candidate.conversationId,
          messageId: held.messageId,
          role: 'customer',
          direction: 'inbound',
          text: held.text,
          at: this.now(),
        });
      } catch {
        return this.pausedContinuation(candidate, 'transcript_unavailable');
      }
      if (verdict.kind === 'unavailable') {
        return this.pausedContinuation(candidate, 'transcript_unavailable');
      }
      if (verdict.kind === 'withhold') {
        // A terminal omission: one audited withholding, its exact release and the retired continuation, in
        // one transaction that proves the same authority first. None of the stored text is carried.
        return this.store.transaction(candidate.companyId, (tx) =>
          this.omitInTransaction(tx, candidate, 'transcript_withheld'),
        );
      }

      // 2b. The case's request summary as its *own* field, decided independently and under its own stable
      // key. The two fields never share a verdict: the inbound being allowed says nothing about the summary,
      // so the stored summary is not carried because its sibling was. A withheld optional field is omitted —
      // the turn still runs on the text the customer actually wrote — while an outage pauses it, because
      // nothing may be dispatched from a view one of whose fields nobody could decide.
      let requestSummary: string | null = null;
      if (held.requestSummaryCandidate !== null) {
        let summaryVerdict: Awaited<ReturnType<TranscriptProjectionPort['reviewCaseRequestSummary']>>;
        try {
          summaryVerdict = await seam.projection.reviewCaseRequestSummary({
            companyId: candidate.companyId,
            caseId: held.caseId,
            conversationId: candidate.conversationId,
            text: held.requestSummaryCandidate,
            at: this.now(),
          });
        } catch {
          return this.pausedContinuation(candidate, 'transcript_unavailable');
        }
        if (summaryVerdict.kind === 'unavailable') {
          return this.pausedContinuation(candidate, 'transcript_unavailable');
        }
        requestSummary = summaryVerdict.kind === 'keep' ? summaryVerdict.text : null;
      }

      // 2c. The revision in force, read again after both fields were projected: a revision that moved while
      // they were being decided means the view was decided under rules that no longer stand, so it is
      // dropped here rather than dispatched to a model. Publication checks the same revision a third time,
      // after the draft exists, so a slow model cannot publish a view this check admitted long ago.
      let revisionAfterProjection: number | null;
      try {
        revisionAfterProjection = await seam.projection.readRevision(candidate.companyId);
      } catch {
        return this.pausedContinuation(candidate, 'transcript_unavailable');
      }
      if (revisionAfterProjection === null) {
        return this.pausedContinuation(candidate, 'transcript_unavailable');
      }
      if (revisionAfterProjection !== held.revision) {
        return this.pausedContinuation(candidate, 'revision_drift');
      }

      // 2d. The whole dispatch authority and the exact prepared binding, demanded once more on freshly
      // locked rows as the last thing before the draft: the credential, the receipt, the grant, the proof,
      // the hold, the case authority, the case, the resource and the guard revision that the projection
      // proved can all have moved while the two fields were reviewed and the revision was read, and the
      // model's own input cannot be taken back by the publication refusal that would follow it. The
      // publication half keeps its own independent proofs; this one only stops a view from reaching the
      // model at all.
      const dispatched = await this.store.transaction(candidate.companyId, (tx) =>
        this.reproveHeldAuthorityInTransaction(tx, candidate, held),
      );
      if (dispatched !== null) return dispatched;

      // 3. The model, with no lock and no transaction: it is handed the closed view and nothing else. The
      // dispatch check above is the last thing before it: nothing is awaited between that proof and this
      // call, so the view reaches the model under exactly the authority that was just proved for it.
      const view: HeldTurnView = {
        channel: HELD_REPLY_CHANNEL,
        caseId: held.caseId,
        conversationId: candidate.conversationId,
        messageId: held.messageId,
        requestedAt: held.requestedAt,
        text: verdict.text,
        requestSummary,
      };
      let draft: HeldReplyDraft | null = null;
      try {
        draft = await seam.model.draft(view);
      } catch {
        // A model that could not answer has decided nothing: no row is written, the continuation stays
        // queued, and the next pass reads the queue as it then stands.
        return this.pausedContinuation(candidate, 'model_unavailable');
      }

      // 3b. The appointment fact, read only for the one kind that asks for it and only after the model has
      // answered: a change this channel declines, a request for a person, an ordinary reply, a draft nobody
      // could build and a model that omitted its answer all read nothing at all. The read is scoped by the
      // authority, so the same short check the dispatch takes is taken again in a transaction of its own
      // that ends before the port is called; the sentence that repeats a schedule is then rendered by this
      // app from this outcome after the publication's own re-proof, never from the model's wording.
      let facts: BookingFactOutcome | null = null;
      if (draft?.kind === 'booking_status') {
        const appointment = await this.bookingStatusFacts(candidate, held);
        if (appointment.kind === 'paused') return appointment.outcome;
        facts = appointment.facts;
      }

      // 4. Publication, proving the authority and the guard revision again, in one commit with the stamp,
      // the finished continuation and the released hold.
      return this.store.transaction(candidate.companyId, (tx) =>
        this.publishInTransaction(tx, candidate, held, view, draft, facts),
      );
    });
  }

  /**
   * The one appointment read of this pass, taken only for a `booking_status` draft and only after it.
   *
   * The read is scoped by the authority, so it is not taken from a proof that was taken before a model ran:
   * the same short check the dispatch takes is taken again in a transaction of its own, which writes
   * nothing and ends before the port is called, and only an authority that still stands leaves this pass
   * with a fact. The read itself is of exactly the scope that proof names — this company, this case and the
   * internal resource reference this view was prepared with — and it decides nothing else. A port this
   * composition never injected, or one that throws, is not a fact: both leave `null`, and the copy that
   * answers a status question then says truthfully that the details cannot be confirmed. Nothing from this
   * read is added to the view the model was handed.
   */
  private async bookingStatusFacts(
    candidate: ContinuationCandidate,
    held: PreparedHeldTurn,
  ): Promise<
    | { readonly kind: 'paused'; readonly outcome: ConversationContinuationOutcome }
    | { readonly kind: 'read'; readonly facts: BookingFactOutcome | null }
  > {
    const refused = await this.store.transaction(candidate.companyId, (tx) =>
      this.reproveHeldAuthorityInTransaction(tx, candidate, held),
    );
    if (refused !== null) return { kind: 'paused', outcome: refused };

    const port = this.heldReply?.bookingFacts ?? null;
    if (port === null) return { kind: 'read', facts: null };
    try {
      return {
        kind: 'read',
        facts: await port.read({
          companyId: candidate.companyId,
          caseId: held.caseId,
          resourceId: held.resourceId,
        }),
      };
    } catch {
      return { kind: 'read', facts: null };
    }
  }

  /** One bounded pause of a candidate: nothing was written and nothing may run under it. */
  private pausedContinuation(
    candidate: ContinuationCandidate,
    reason: ConversationContinuationPause,
  ): ConversationContinuationOutcome {
    return {
      ok: true,
      kind: 'paused',
      conversationId: candidate.conversationId,
      challengeAlias: candidate.challengeAlias,
      reason,
    };
  }

  private settledPaused(
    candidate: ContinuationCandidate,
    reason: ConversationContinuationPause,
  ): Extract<HeldResumeLock, { readonly kind: 'settled' }> {
    return { kind: 'settled', outcome: this.pausedContinuation(candidate, reason) };
  }

  /**
   * The rows one held resume is decided on, read under their locks.
   *
   * Everything here is re-read by the publication half as well, never inherited from this one: the
   * receipt's *current* bound kid — the kid an explicit retry bound, else the admitting one — has to hold
   * live read *and* send, the conversation has to be inside its retention window, the receipt has to be a
   * live admission, the continuation has to be the one this completed grant queued, the completion has to
   * have moved, and the case has to be this composition's proven Conversations case with its exact hold
   * still active. The two terminal answers — an admission whose window closed and a hold that was released
   * — retire the continuation in this transaction, so a queued turn never looks executable after the
   * window it belonged to ended.
   */
  private async lockHeldResume(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
  ): Promise<HeldResumeLock> {
    const kidId = candidate.eligibleKidId ?? candidate.admittingKidId;
    if (kidId === null) return this.settledPaused(candidate, 'credential_not_found');

    const binding = await tx.intake.lockWorkBinding({
      companyId: candidate.companyId,
      endpoint: this.endpointValue,
      principalId: candidate.principalId,
      kidId,
      ownerId: candidate.ownerId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      address: candidate.address,
    });
    if (binding.kind === 'credential_not_found') {
      return this.settledPaused(candidate, 'credential_not_found');
    }
    if (binding.kind === 'conversation_not_found') {
      return this.settledPaused(candidate, 'conversation_not_live');
    }

    const { principal, kid, conversation, receipt } = binding;
    // The instant is sampled after the locks the binding just took, so a lifetime, a retention window and
    // both grant halves are judged on the rows this transaction holds rather than before it waited.
    const at = this.now();
    // A continuation belongs to the window of the receipt that earned it. When that window has closed —
    // the conversation retired, the admission spent or withheld, the hold ended — nothing may run it
    // later, so it is retired here, in this transaction and under its own compare-and-set, instead of
    // being left queued behind a hold that no longer exists.
    const conversationRefusal = lockedConversationRefusal(conversation, at);
    if (receipt === null || conversationRefusal !== null || !isLiveReceipt(receipt, at)) {
      await tx.proof.retireContinuation({
        companyId: candidate.companyId,
        conversationId: candidate.conversationId,
        clientMessageId: candidate.clientMessageId,
        challengeAlias: candidate.challengeAlias,
        at,
      });
      return this.settledPaused(
        candidate,
        conversationRefusal !== null ? 'conversation_not_live' : 'receipt_not_live',
      );
    }
    if ((receipt.eligibleKidId ?? receipt.admittingKidId) !== kid.kidId) {
      return this.settledPaused(candidate, 'binding_changed');
    }
    // The two halves are demanded together, on the locked rows: a kid that lost either one pauses the
    // receipt before any model invocation, and no other credential of the principal is borrowed.
    if (
      lockedGrantRefusal(principal, kid, READ_SCOPE, at) !== null ||
      lockedGrantRefusal(principal, kid, SEND_SCOPE, at) !== null
    ) {
      return this.settledPaused(candidate, 'grant_not_live');
    }

    const key = {
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      challengeAlias: candidate.challengeAlias,
    };
    const continuation = await tx.proof.readContinuation(key);
    if (continuation === null || continuation.state !== 'queued') {
      return this.settledPaused(candidate, 'continuation_retired');
    }
    // The row's own schedule, read on the locked rows at this transaction's instant: the continuation has
    // to be the one this pass read — same generation — and it has to be due now. A generation this pass
    // did not read means another pass or an explicit authorized rebind re-scheduled the row while this one
    // waited, so the schedule that stands is not this pass's to act on, and a row that is not due yet is
    // left for the pass its own bounded instant names. Neither is a refusal of the work: both are pauses
    // that write nothing at all.
    if (continuation.scheduleVersion !== candidate.scheduleVersion) {
      return this.settledPaused(candidate, 'schedule_moved');
    }
    if (continuation.dueAt === null || continuation.dueAt.getTime() > at.getTime()) {
      return this.settledPaused(candidate, 'schedule_pending');
    }
    const completion = await tx.proof.readCompletion(key);
    if (completion === null || completion.state !== 'completed') {
      return this.settledPaused(candidate, 'completion_outstanding');
    }

    // The actor and the case authority are re-proved by the issuance service's own judgement on the stored
    // intent: the case is still this composition's proven automation case on a proven Conversations
    // origin, and the trusted directory still names exactly one owner, actor and contact.
    if (conversation.caseId === null) return this.settledPaused(candidate, 'case_unproven');
    const target = await tx.issuance.lockTarget({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      caseId: conversation.caseId,
    });
    if (target.intent === null) return this.settledPaused(candidate, 'case_unproven');
    if (target.intent.state !== 'active' || target.intent.terminalAt !== null) {
      // The exact hold this grant was earned on has been released terminally: its challenge was expired,
      // withheld or locked, so nothing may resume it. Retiring the continuation in this transaction is what
      // stops a terminal expiry from leaving a queued turn that still looks executable; the stable verdict,
      // the completion and the audit stay exactly as recorded.
      await tx.proof.retireContinuation({ ...key, at });
      return this.settledPaused(candidate, 'hold_released');
    }
    return { kind: 'locked', principal, kid, conversation, receipt, intent: target.intent };
  }

  /**
   * The facts a safe view is built from, or the terminal answer that nothing may be built.
   *
   * The admitted text of the held turn is re-read from its own committed row — this case, this conversation's
   * own private address, the inbound direction the held link proved — and the case's own summary is read as
   * its own field, so the model is never handed a case document. The revision in force is fenced and read
   * here, with the rows locked, because it is the revision the view will be projected under. Nothing is
   * decided about the text itself: that is the gate's own review, which runs outside every transaction.
   */
  private async prepareInTransaction(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
  ): Promise<PreparedContinuation> {
    const lock = await this.lockHeldResume(tx, candidate);
    if (lock.kind === 'settled') return lock;
    const { conversation, receipt, intent } = lock;
    const seam = this.heldReply;
    if (seam === null) return this.settledPaused(candidate, 'projection_unavailable');
    if (conversation.caseId === null) return this.settledPaused(candidate, 'case_unproven');

    const revalidated = await this.issuance.revalidateHeldContinuationInTransaction(tx, intent);
    if (revalidated.kind !== 'held') return this.settledPaused(candidate, 'case_unproven');

    // The checked attached-case read authority of exactly this conversation: the same shared decision the
    // State and page projections take, on the rows this transaction holds, and no second rule for a reply.
    const at = this.now();
    const authority = await readConversationCaseAuthority(tx, seam.directory, { conversation, at });
    if (!authority.ok) return this.settledPaused(candidate, 'case_unproven');
    if (receipt.messageId === null) return this.settledPaused(candidate, 'receipt_not_live');

    // The admitted text of the held turn, read from the row the receipt's own committed checkpoint wrote: the
    // receipt names exactly one admitted message, the checkpoint and the row committed together with it, and
    // this row is the only place that text lives. It has to be this case, this conversation's own private
    // address and the inbound direction the held link proved; anything else is not this turn.
    const stored = await tx.messages.findById(candidate.companyId, receipt.messageId);
    if (
      stored === null ||
      !('delivery' in stored) ||
      stored.caseId !== conversation.caseId ||
      stored.from.address !== conversation.address
    ) {
      return this.settledPaused(candidate, 'receipt_not_live');
    }

    // The case's own public request summary, taken as its own *candidate* field: the case document is never
    // handed to a model, so one field is read and every other field — details, participants, decisions,
    // pending actions, owner, verification, links — stays where it is. This read decides nothing about the
    // field: it only bounds the text, and the guard's own materialized review of it runs afterwards, outside
    // this transaction, under the summary's own stable field key. A summary this read cannot carry safely —
    // absent, blank, not text, or past the shared bound — is omitted rather than truncated.
    const serviceCase = await tx.cases.findById(candidate.companyId, conversation.caseId);
    const requestSummaryCandidate =
      serviceCase === null ? null : heldTurnSummaryCandidate(serviceCase.request.summary);

    // The revision this view is projected under, fenced and read inside this transaction: a publication
    // that lands concurrently cannot slip between the fence and the read.
    await tx.guard.settings.fence(candidate.companyId);
    const active = await tx.guard.settings.readActive(candidate.companyId);

    return {
      kind: 'prepared',
      held: {
        caseId: conversation.caseId,
        messageId: receipt.messageId,
        requestedAt: utcIso(at),
        text: stored.text,
        requestSummaryCandidate,
        revision: active?.revision ?? 0,
        verificationId: intent.verificationId,
        intentId: intent.intentId,
        kidId: lock.kid.kidId,
        resourceId: authority.resourceId,
      },
    };
  }

  /**
   * The whole authority and the exact prepared binding, proved on the rows a fresh short transaction locks.
   *
   * It is taken twice, and each time as the last thing before the step it gates: immediately before the
   * model is handed the view, and — only for a `booking_status` draft — once more before the appointment
   * fact that answer is rendered from is read.
   *
   * A continuation is prepared in one transaction and answered outside it: the gate's review of the stored
   * text, its review of the case summary and the re-read of the revision all run with no row lock held, and
   * only the model after them decides whether anything will ever be written. An authority that lapses in
   * that gap is not the publication half's to catch, because model input already delivered cannot be taken
   * back by a publication refusal. So the same judgement the projection and the publication take is taken
   * here, once more, at this transaction's own instant: the receipt's current bound kid with live read *and*
   * send, the conversation's retention and the live admission, the continuation still queued under a
   * completed grant, this composition's proven automation case with its exact hold still active, the shared
   * case read authority — origin, owner, address, case, resource, actor and the completed audit, which has to
   * be this view's exact verification and the intent's exact actor — the proof's own policy-limited scope and
   * deadline, the fence-guarded guard revision the view was projected under, and the prepared identity
   * itself: another kid, intent, verification, case or held message is not the view this pass projects. The
   * clock is then taken once more at the end of the transaction, after the fence: the receipt, the retention
   * window, both grant halves and the proof's deadline are judged again at the instant the transaction ends.
   *
   * `null` is the answer that the projected view still stands; anything else is the pause this pass stands
   * for, having drafted nothing. The transaction ends before the step it gates — the draft, or the appointment
   * read — so no row lock and no fence of this check is held across either; the conversation's session lock
   * around the whole pass is the caller's, and its lifecycle is exactly what it was.
   */
  private async reproveHeldAuthorityInTransaction(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
    held: PreparedHeldTurn,
  ): Promise<ConversationContinuationOutcome | null> {
    const seam = this.heldReply;
    if (seam === null) return this.pausedContinuation(candidate, 'projection_unavailable');
    const lock = await this.lockHeldResume(tx, candidate);
    if (lock.kind === 'settled') return lock.outcome;
    const { principal, kid, conversation, receipt, intent } = lock;
    // The rows the view was written for: a resume that locked another kid, another intent, another
    // verification, another case or another held message is not this pass's view, whatever else it proves.
    const identity = this.preparedIdentityRefusal(lock, held);
    if (identity !== null) return this.pausedContinuation(candidate, identity);

    // The instant is sampled after the locks, so every window below judges the rows this transaction holds.
    const at = this.now();
    // The hold this continuation resumes, on the stored intent: the case is still this composition's proven
    // automation case, the intent is still active and its proof's policy-limited window still open.
    const revalidated = await this.issuance.revalidateHeldContinuationInTransaction(tx, intent);
    if (revalidated.kind !== 'held') return this.pausedContinuation(candidate, 'case_unproven');
    // The shared attached-case read authority, decided on this same locked conversation at this instant: the
    // actor who may be shown the case is not implied by the case still being this composition's.
    const authority = await readConversationCaseAuthority(tx, seam.directory, { conversation, at });
    if (!authority.ok) return this.pausedContinuation(candidate, 'case_unproven');
    // The exact prepared proof and the intent's own actor: an authority this case still admits under
    // another verification, or for another subject than the one the hold names, is not the authority the
    // view was prepared with. The resource reference the appointment read is scoped by is demanded here
    // too, so the fact read a status answer takes is always about the resource this view's proof named.
    if (
      authority.verificationId !== held.verificationId ||
      authority.subjectActorId !== intent.subjectActorId ||
      authority.resourceId !== held.resourceId
    ) {
      return this.pausedContinuation(candidate, 'case_unproven');
    }
    // The proof itself: both live scopes say nothing about the exact verification and the deadline it was
    // granted under, so the scope is read again and compared with the one the view carries.
    const scope = await tx.proof.readScope({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      challengeAlias: candidate.challengeAlias,
    });
    if (
      scope === null ||
      scope.verificationId !== held.verificationId ||
      scope.expiresAt.getTime() <= at.getTime()
    ) {
      return this.pausedContinuation(candidate, 'proof_not_live');
    }
    // The revision this view was projected under, fenced and read last: a publication that landed while the
    // two fields were reviewed makes the view one nobody projected under the rules now in force.
    await tx.guard.settings.fence(candidate.companyId);
    const active = await tx.guard.settings.readActive(candidate.companyId);
    if ((active?.revision ?? 0) !== held.revision) {
      return this.pausedContinuation(candidate, 'revision_drift');
    }
    // The clock is sampled once more at the end of the transaction, because acquiring the fence above and
    // reading the revision took time of its own: the receipt, the retention window, both grant halves and
    // the proof's policy-limited deadline are judged again at the instant this transaction ends, so a
    // window that closed while the fence was waited for stops the view here rather than reaching a model.
    const finalAt = this.now();
    if (!isLiveReceipt(receipt, finalAt)) {
      return this.pausedContinuation(candidate, 'receipt_not_live');
    }
    if (lockedConversationRefusal(conversation, finalAt) !== null) {
      return this.pausedContinuation(candidate, 'conversation_not_live');
    }
    if (
      lockedGrantRefusal(principal, kid, READ_SCOPE, finalAt) !== null ||
      lockedGrantRefusal(principal, kid, SEND_SCOPE, finalAt) !== null
    ) {
      return this.pausedContinuation(candidate, 'grant_not_live');
    }
    if (scope.expiresAt.getTime() <= finalAt.getTime()) {
      return this.pausedContinuation(candidate, 'proof_not_live');
    }
    return null;
  }

  /**
   * The exact prepared identity, compared on rows a fresh transaction has locked.
   *
   * A view is projected once and then answered outside that transaction, so both the dispatch check and the
   * publication demand the same rows of the binding they lock: the kid is the credential the view was proven
   * for, the issuance intent is the hold it resumes, the held message is the inbound it carries and the case
   * is the one it names. The intent's verification is then the proof the view was earned on, so a *currently
   * valid* proof of the same case is never mistaken for this one.
   *
   * `heldMessageId` is the message the answer belongs to: the publication passes the id its view names, which
   * is the held message unless the view itself has changed. `null` is the answer that the identity still
   * stands.
   */
  private preparedIdentityRefusal(
    locked: Extract<HeldResumeLock, { readonly kind: 'locked' }>,
    held: PreparedHeldTurn,
    heldMessageId: string = held.messageId,
  ): ConversationContinuationPause | null {
    if (
      locked.kid.kidId !== held.kidId ||
      locked.intent.intentId !== held.intentId ||
      locked.receipt.messageId !== heldMessageId ||
      locked.conversation.caseId !== held.caseId
    ) {
      return 'binding_changed';
    }
    if (locked.intent.verificationId !== held.verificationId || locked.conversation.caseId === null) {
      return 'case_unproven';
    }
    return null;
  }

  /**
   * The omission transaction: the same authority, proved first, and then the terminal withholding itself.
   *
   * It exists as a transaction of its own because the decision that ends the turn — the gate's review of the
   * stored text — is taken outside every transaction. Nothing is written when the authority it needs is no
   * longer there; the candidate is answered with the pause or retirement that already stands.
   */
  private async omitInTransaction(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
    reason: HeldReplyWithholding,
  ): Promise<ConversationContinuationOutcome> {
    const lock = await this.lockHeldResume(tx, candidate);
    if (lock.kind === 'settled') return lock.outcome;
    return this.omitHeldReply(tx, candidate, lock.intent, this.now(), reason);
  }

  /**
   * The publication half: the same authority, proof and revision, proved again after the model and again at
   * a fresh instant after the guard's own decision.
   *
   * Three instants, and each one judges what it can still see: the transaction's own `at` re-locks the rows
   * and re-proves the case, the actor and the revision the view was projected under; `writtenAt` is sampled
   * after the guard's slow publication decision and re-proves the receipt, the conversation window, both
   * scopes, the case read authority, the hold and the proof's own policy-limited deadline; and only then is
   * the reply written. Two live scopes therefore never stand in for a live proof, a live hold or a current
   * authority.
   *
   * The reply, its transcript member, the finished continuation and the released held link and turn are one
   * commit. A part of that commit which does not take throws, so the caller's transaction rolls back and
   * the next pass reads the queue as it then stands: a stored reply nobody may read, or a released turn
   * whose reply did not commit, is never left behind.
   *
   * A `request_handoff` draft is the one outcome that writes before its copy exists, because the fixed
   * sentence depends on the queue row the intake left. Everything the same transaction wrote is therefore
   * part of the same unit: a refusal, an omission or a lapsed authority after that row rolls the whole
   * transaction back, so a committed request never outlives the answer that belongs to it.
   */
  private async publishInTransaction(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
    held: PreparedHeldTurn,
    view: HeldTurnView,
    draft: HeldReplyDraft | null,
    facts: BookingFactOutcome | null,
  ): Promise<ConversationContinuationOutcome> {
    const lock = await this.lockHeldResume(tx, candidate);
    if (lock.kind === 'settled') return lock.outcome;
    const { conversation, receipt, kid, intent } = lock;
    // The clock is sampled after the locks this transaction took, so every instant below judges the rows it
    // actually holds.
    const at = this.now();

    // The exact rows the model was handed a view of: another kid, another challenge, another intent, another
    // case or another held message means this draft is not this turn's answer, so it is discarded unread.
    const identity = this.preparedIdentityRefusal(lock, held, view.messageId);
    if (identity !== null) return this.pausedContinuation(candidate, identity);
    // The identity has already refused a held turn without a case; restating it here keeps every read below
    // on one string, and adds no second rule about which case this reply belongs to.
    const caseId = conversation.caseId;
    if (caseId === null) return this.pausedContinuation(candidate, 'case_unproven');
    const revalidated = await this.issuance.revalidateHeldContinuationInTransaction(tx, intent);
    if (revalidated.kind !== 'held') return this.pausedContinuation(candidate, 'case_unproven');

    const seam = this.heldReply;
    if (seam === null) return this.pausedContinuation(candidate, 'projection_unavailable');
    const authority = await readConversationCaseAuthority(tx, seam.directory, { conversation, at });
    if (!authority.ok) return this.pausedContinuation(candidate, 'case_unproven');
    // The appointment fact this pass read was scoped by the internal resource reference the view was
    // prepared with. A live authority that now names another resource cannot disclose a sentence about the
    // old one, so the resource is demanded here exactly as the other identities are.
    if (authority.resourceId !== held.resourceId) {
      return this.pausedContinuation(candidate, 'case_unproven');
    }

    // The revision in force, taken under its own fence inside this final disclosure transaction: a
    // publication that landed while the model was drafting is a drift, and a drifted view is discarded
    // rather than published under rules nobody projected it with.
    await tx.guard.settings.fence(candidate.companyId);
    const active = await tx.guard.settings.readActive(candidate.companyId);
    if ((active?.revision ?? 0) !== held.revision) {
      return this.pausedContinuation(candidate, 'revision_drift');
    }

    // A request for a person is a discrete outcome, not a reply body: the model's own text is never the
    // acknowledgement. The queue item, its audit event and the case's `awaiting_operator` status are written
    // here — in this transaction, under the fence, by the ordinary intake the direct request path uses — and
    // the app's fixed sentence about the row this transaction holds is what answers the customer.
    //
    // The hold this row ends was verified above, in this same transaction and before this write: the queue
    // item is written only under that proof, and the fixed sentence below is published under the
    // continuation's own verification of the same tuple, so the transfer this transaction wrote is judged as
    // the same case rather than as a case that moved.
    let handoff: ConversationHandoffOutcome | null = null;
    if (draft !== null && draft.kind === 'request_handoff') {
      handoff = await HandoffIntakeService.requestConversationHandoff(tx, {
        companyId: candidate.companyId,
        caseId,
        actorId: authority.subjectActorId,
        at,
      });
    }

    // Every check below runs with the request already written, so a returned pause would commit the queue
    // item, its audit event and the case status behind a copy nobody published. A written request answers a
    // refusal with the rollback instead, and the continuation stays queued for a pass that can do both.
    const stop = (reason: ConversationContinuationPause): ConversationContinuationOutcome => {
      if (handoff !== null) throw new HeldReplyRollback();
      return this.pausedContinuation(candidate, reason);
    };

    const copy = handoff === null ? null : handoffReplyCopy(handoff);
    // The two outcomes whose copy is this app's, not the model's: the fixed guarded decline of a change
    // this channel cannot make (which offers an adviser and requests nothing) and the status sentence
    // rendered from the appointment fact read under this authority. A model's own wording never becomes a
    // schedule, a change or a referral claim.
    const fixed = handoff === null && draft !== null ? heldReplyFixedCopy(draft, facts) : null;
    // A draft that could not be built into a publishable message — none was returned, or its body was blank,
    // not text, or past the bound — omits the turn: this seam never types a dummy body, a fixed substitute or
    // a canned adviser claim into a transcript to fill the gap.
    const text = copy ?? fixed;
    const answer: HeldReplyDraft | null =
      text !== null ? { kind: 'reply', text } : handoff === null ? draft : null;
    const message =
      answer === null
        ? null
        : heldReplyMessage({
            companyId: candidate.companyId,
            caseId,
            address: conversation.address,
            inReplyToMessageId: view.messageId,
            messageId: heldReplyMessageId({
              companyId: candidate.companyId,
              conversationId: candidate.conversationId,
              clientMessageId: candidate.clientMessageId,
              challengeAlias: candidate.challengeAlias,
            }),
            createdAt: utcIso(at),
            draft: answer,
          });
    if (message === null) {
      if (handoff !== null) throw new HeldReplyRollback();
      return this.omitHeldReply(tx, candidate, intent, at, 'reply_omitted');
    }

    const published = await seam.publication.publishWithOrigin(tx.guard, message);

    // The guard decision is the last slow step before the row is written, so the instant and every grant
    // are judged again after it: a receipt or a grant that lapsed while the decision was taken stores no
    // reply, and the pass leaves the continuation queued instead of publishing under an ended hold.
    const writtenAt = this.now();
    if (!isLiveReceipt(receipt, writtenAt)) return stop('receipt_not_live');
    if (lockedConversationRefusal(conversation, writtenAt) !== null) {
      return stop('conversation_not_live');
    }
    if (
      lockedGrantRefusal(lock.principal, kid, READ_SCOPE, writtenAt) !== null ||
      lockedGrantRefusal(lock.principal, kid, SEND_SCOPE, writtenAt) !== null
    ) {
      return stop('grant_not_live');
    }

    // Both scopes being live says nothing about the proof the turn was earned on or the hold it resumed:
    // those are re-read here, at this same fresh instant and after the guard's slow decision, so the last
    // effect of this pass is written only under a proof, a hold and a completion that still stand. A proof
    // whose policy-limited window has closed is not a refusal of the reply — nothing is written at all and
    // the continuation is left queued for a window that is still open. The same exact check is taken after a
    // request this transaction wrote: its own `awaiting_operator` status is the verified continuation's
    // allowance, not a moved case, and every other tuple it names is compared unchanged.
    const stillHeld = await this.issuance.revalidateHeldContinuationInTransaction(tx, intent);
    if (stillHeld.kind !== 'held') return stop('case_unproven');
    // The shared case read authority the projection was admitted under, decided again on the same locked
    // conversation at this fresh instant: the actor who may be shown a case is not implied by the case still
    // being this composition's, and it is the authority the reply is written under.
    const authorityAt = await readConversationCaseAuthority(tx, seam.directory, { conversation, at: writtenAt });
    if (!authorityAt.ok) return stop('case_unproven');
    // The queue item was written under one actor, one case and one verification, and the authority that
    // closes this turn has to be the same three: anything else is a request this reply does not answer.
    if (
      handoff !== null &&
      (authorityAt.caseId !== authority.caseId ||
        authorityAt.subjectActorId !== authority.subjectActorId ||
        authorityAt.verificationId !== authority.verificationId)
    ) {
      throw new HeldReplyRollback();
    }
    const scope = await tx.proof.readScope({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      challengeAlias: candidate.challengeAlias,
    });
    if (
      scope === null ||
      scope.verificationId !== held.verificationId ||
      scope.expiresAt.getTime() <= writtenAt.getTime()
    ) {
      return stop('proof_not_live');
    }
    const completionNow = await tx.proof.readCompletion({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      challengeAlias: candidate.challengeAlias,
    });
    if (completionNow === null || completionNow.state !== 'completed') {
      return stop('completion_outstanding');
    }
    const continuationNow = await tx.proof.readContinuation({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      challengeAlias: candidate.challengeAlias,
    });
    if (continuationNow === null || continuationNow.state !== 'queued') {
      return stop('continuation_retired');
    }

    if (published.kind === 'omitted' || published.origin === 'fallback') {
      // The guard refused the drafted reply. Its own fixed copy is the platform's receipt, not this
      // conversation's model copy, and the transcript's `model_reply` provenance would mislabel a system
      // fallback as a model turn — so neither the refused body nor the substitution is stored or stamped.
      // The held turn is withheld terminally instead, in this same transaction, and its continuation is
      // retired: a guard refusal is a definite omission and never becomes customer copy. A request written
      // in this transaction is not withheld for it: the queue item, its audit event and the case status roll
      // back with the copy the guard declined to publish.
      if (handoff !== null) throw new HeldReplyRollback();
      return this.omitHeldReply(tx, candidate, intent, writtenAt, 'reply_omitted');
    }

    const reply = await tx.messages.recordOutbound(
      published.message,
      storedProducer(published, { authorKind: 'automation' }),
    );
    // The member is stamped from the row this transaction just published and from its recorded automation
    // producer, which is what makes the turn an assistant turn no reader has to guess at.
    const stamped = await tx.visibility.stamp({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      caseId,
      messageId: reply.messageId,
      role: 'assistant',
      provenance: 'model_reply',
    });
    if (stamped.kind === 'refused') throw new HeldReplyRollback();
    // The continuation this grant queued is finished exactly once, and the exact held link and occupied
    // turn of this message are released under it, in the same commit as the reply they describe.
    const finished = await tx.proof.completeContinuation({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      challengeAlias: candidate.challengeAlias,
      at: writtenAt,
    });
    if (finished === null) throw new HeldReplyRollback();
    await this.releaseHeldTurn(tx, candidate, intent);
    return {
      ok: true,
      kind: 'replied',
      conversationId: candidate.conversationId,
      challengeAlias: candidate.challengeAlias,
      messageId: reply.messageId,
    };
  }

  /**
   * Close a held turn without a reply: one audited terminal withholding, its exact release, and the
   * continuation retired, in the caller's transaction.
   *
   * This is the definite omission of the held reply. The intent is terminated at its exact live stage and
   * generation, one deterministic `verification_withheld` event records it, a challenge record still
   * waiting is abandoned, and the held link and occupied turn of exactly this message are released.
   * Nothing of the stored text, the draft or a guard substitution is written, and no booking, handoff,
   * proposal or confirmation is touched.
   */
  private async omitHeldReply(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
    intent: IssuanceIntent,
    at: Date,
    reason: HeldReplyWithholding,
  ): Promise<ConversationContinuationOutcome> {
    // The hold this transaction locked is the active stage the resume proved; anything else is a row this
    // transaction may not terminate under an omission it did not decide.
    if (intent.state !== 'active') throw new HeldReplyRollback();
    const ended = await tx.issuance.terminate({
      companyId: candidate.companyId,
      intentId: intent.intentId,
      expectedGeneration: intent.generation,
      expectedState: intent.state,
      state: 'unavailable',
      at,
    });
    if (ended.kind !== 'advanced') throw new HeldReplyRollback();

    await tx.audit.append({
      contractVersion: CONTRACT_VERSION,
      eventId: heldReplyWithheldEventId(candidate),
      companyId: candidate.companyId,
      caseId: intent.caseId,
      occurredAt: utcIso(at),
      kind: 'verification_withheld',
      details: { terminal: 'unavailable' },
    });

    const record = await tx.verifications.findById(candidate.companyId, intent.verificationId);
    if (record !== null && record.status === 'pending') {
      await tx.verifications.settle({
        companyId: candidate.companyId,
        verificationId: intent.verificationId,
        expectedStatus: 'pending',
        status: 'abandoned',
        completedAt: utcIso(at),
      });
    }

    await this.releaseHeldTurn(tx, candidate, intent);
    const retired = await tx.proof.retireContinuation({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      challengeAlias: candidate.challengeAlias,
      at,
    });
    if (retired === null) throw new HeldReplyRollback();
    return {
      ok: true,
      kind: 'withheld',
      conversationId: candidate.conversationId,
      challengeAlias: candidate.challengeAlias,
      reason,
    };
  }

  /** The exact held link and occupied turn of this message, cleared and released, and nothing else. */
  private async releaseHeldTurn(
    tx: ConciergeTransactionScope,
    candidate: ContinuationCandidate,
    intent: IssuanceIntent,
  ): Promise<void> {
    await tx.issuance.clearHeld({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      caseId: intent.caseId,
      verificationId: intent.verificationId,
    });
    await tx.issuance.releaseTurn({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
    });
  }


  /**
   * The one authentication every proof request shares: credential, the `verify` route scope, subject.
   *
   * The preflight transaction it then runs only *reads*: it resolves the authenticated tuple, the owner
   * this subject already resolves to and the conversation's private address, and its locks are
   * released before the session lock is asked for.
   */
  private async authenticate(
    request: ConversationProofRetryRequest,
  ): Promise<
    | { readonly ok: true; readonly access: ProofAccess; readonly preflight: ProofPreflight }
    | Extract<ConversationFailure, { readonly ok: false }>
  > {
    const parsed = this.authenticator.parseAuthorization(request.authorization);
    if (!parsed.ok) return conversationFailure('invalid_credential', parsed.reason);
    const resolved = await this.authenticator.authenticateCredential(parsed.credential);
    if (!resolved.ok) return resolved;
    const scopeFailure = this.authenticator.authorizeScope(resolved.access, VERIFY_SCOPE);
    if (scopeFailure !== null) return scopeFailure;
    const bound = this.authenticator.bindSubject(request.subject, resolved.access);
    if (!bound.ok) return bound;

    const access: ProofAccess = { access: resolved.access, subjectBindings: bound.subjectBindings };
    const preflight = await this.preflight(access, request.conversationId);
    if (preflight.ok === false) return preflight;
    return { ok: true, access, preflight: preflight.preflight };
  }

  /** The read-only preflight: the tuple, the owner and the private address, and nothing decided. */
  private async preflight(
    access: ProofAccess,
    conversationId: string,
  ): Promise<
    | { readonly ok: true; readonly preflight: ProofPreflight }
    | Extract<ConversationFailure, { readonly ok: false }>
  > {
    if (!isCanonicalUuidV4(conversationId)) {
      return conversationFailure('invalid_request', 'malformed_conversation_id');
    }
    const { companyId, endpoint } = access.access;
    try {
      return await this.store.transaction(companyId, async (tx) => {
        const locked = await tx.intake.lockAccess({
          companyId,
          principalId: access.access.principalId,
          endpoint,
          kidId: access.access.kidId,
          conversationId,
          aliases: access.subjectBindings.map(({ keyVersion, subjectHmac }) => ({
            keyVersion,
            subjectHmac,
          })),
        });
        if (locked.kind === 'credential_not_found') {
          return conversationFailure('invalid_credential', 'unknown_kid');
        }
        if (locked.kind !== 'locked') {
          return conversationFailure('not_found', 'conversation_not_found');
        }
        return {
          ok: true as const,
          preflight: {
            companyId,
            principalId: locked.principal.principalId,
            ownerId: locked.ownerId,
            conversationId,
            address: locked.conversation.address,
          },
        };
      });
    } catch (error) {
      return this.proofFailure(error);
    }
  }

  /**
   * The one transaction that re-reads the binding, registers the scope and reserves the slot.
   *
   * Every read is repeated here, under the locks this transaction holds: the authenticated tuple and
   * the owner's conversation, the receipt and the turn that holds `M`, the challenge's own binding, the
   * active issuance intent, the case with its immutable origin and the trusted target, the challenge's
   * record and the policy in force. Nothing is taken from the request but the three public identifiers,
   * and the offered code never reaches this method.
   */
  private async reserveInTransaction(
    tx: ConciergeTransactionScope,
    access: ProofAccess,
    preflight: ProofPreflight,
    request: ConversationProofSubmitRequest,
  ): Promise<ReservationDecision> {
    const companyId = preflight.companyId;
    const challenge = await tx.proof.resolveChallenge({
      companyId,
      conversationId: preflight.conversationId,
      challengeAlias: request.challengeAlias,
    });
    if (challenge === null) return refuse('challenge_unavailable');

    const locked = await this.lockedBinding(tx, access, preflight, challenge.clientMessageId);
    if (locked.kind === 'refused') return locked;
    const { conversation, receipt, turn } = locked.binding;

    // The deadline the challenge's own scope committed is judged first, on the authority just re-read,
    // and before the held-turn and receipt assertions below: a challenge at or after its deadline has
    // one answer — 409 `verification_unavailable`, reason `challenge_expired` — whatever its released
    // hold has since become, so a closed challenge is never reported as an unknown one.
    if (
      !Number.isFinite(challenge.expiresAt.getTime()) ||
      this.now().getTime() >= challenge.expiresAt.getTime()
    ) {
      return refuse('challenge_expired');
    }

    // A fresh proof is pinned to the live occupied hold of exactly this message.
    if (turn === null || turn.clientMessageId !== challenge.clientMessageId) {
      return refuse('challenge_unavailable');
    }
    if (conversation.caseId === null || conversation.caseId !== challenge.caseId) {
      return refuse('challenge_unavailable');
    }
    if (receipt.clientMessageId !== challenge.clientMessageId || receipt.messageId === null) {
      return refuse('challenge_unavailable');
    }

    const intent = await this.activeIntent(tx, preflight, challenge);
    if (intent === null) return refuse('challenge_unavailable');

    const verification = await tx.verifications.findById(companyId, challenge.verificationId);
    if (
      verification === null ||
      verification.caseId !== challenge.caseId ||
      verification.status !== 'pending'
    ) {
      return refuse('challenge_unavailable');
    }

    const policy = await this.issuance.currentPolicyInTransaction(tx, companyId);
    if (policy.kind === 'unavailable') return refuse('guard_unavailable');

    const at = this.now();
    // The effective deadline is the earlier of the two committed ones, judged before any slot is
    // taken: a challenge already past it answers 409 and spends nothing.
    const effectiveExpiry = Math.min(challenge.expiresAt.getTime(), Date.parse(verification.expiresAt));
    if (!Number.isFinite(effectiveExpiry) || at.getTime() >= effectiveExpiry) {
      return refuse('challenge_expired');
    }

    // A submission with a slot already, in any state, is never answered by a code-bearing request.
    const existing = await tx.proof.readSubmission({
      companyId,
      conversationId: preflight.conversationId,
      clientMessageId: challenge.clientMessageId,
      challengeAlias: challenge.challengeAlias,
      submissionId: request.submissionId,
    });
    if (existing.kind !== 'absent') return refuse('challenge_settled');

    if (!challenge.scoped) {
      // This challenge activated before the proof scope existed. Its scope is written from the binding
      // just re-read — never from a caller — in the same transaction that then reserves the slot.
      const registered = await tx.proof.registerScope({
        companyId,
        verificationId: challenge.verificationId,
        at,
      });
      if (registered === null) return refuse('challenge_unavailable');
      if (
        registered.conversationId !== challenge.conversationId ||
        registered.clientMessageId !== challenge.clientMessageId ||
        registered.caseId !== challenge.caseId ||
        registered.challengeAlias !== challenge.challengeAlias ||
        registered.issueKey !== challenge.issueKey
      ) {
        return refuse('challenge_unavailable');
      }
    }

    const handle = await tx.issuance.readProtectedHandle(intent.intentId);
    if (handle === null) return refuse('challenge_unavailable');

    const reserved = await tx.verifications.reserveApiAttempt({
      companyId,
      verificationId: challenge.verificationId,
      conversationId: challenge.conversationId,
      clientMessageId: challenge.clientMessageId,
      challengeAlias: challenge.challengeAlias,
      attemptedAt: utcIso(at),
      expectedAttemptsUsed: verification.attempts.used,
      attempts: policy.policy.attempts,
      lifetimeSeconds: policy.policy.lifetimeSeconds,
      submissionId: request.submissionId,
    });

    switch (reserved.kind) {
      case 'reserved':
        return {
          kind: 'reserved',
          slot: {
            companyId,
            verificationId: challenge.verificationId,
            caseId: challenge.caseId,
            conversationId: challenge.conversationId,
            clientMessageId: challenge.clientMessageId,
            challengeAlias: challenge.challengeAlias,
            issueKey: challenge.issueKey,
            reservationId: reserved.reservation.reservationId,
            attemptNumber: reserved.reservation.attemptNumber,
            reservedAt: new Date(reserved.reservation.reservedAt),
            expiresAt: new Date(reserved.reservation.effectiveExpiresAt),
            handle,
          },
        };
      case 'recorded':
        // This exact submission already holds its slot: a code-bearing request repeats nothing.
        return refuse('challenge_settled');
      case 'pending':
        // Another submission of this challenge is still waiting for its answer.
        return refuse('verification_pending');
      case 'blocked':
        return refuse(
          reserved.reason === 'verification_expired' ? 'challenge_expired' : 'challenge_unavailable',
        );
      case 'attempt_conflict':
        return refuse('serialization_conflict');
      case 'scope_mismatch':
      case 'not_found':
        return refuse('challenge_unavailable');
    }
  }

  /**
   * The settlement transaction: the slot's typed result, its immutable verdict and, on a match, the
   * outstanding completion. The store owns every one of those writes and their fences, and the offered
   * code is not an argument.
   *
   * The challenge's own intent is locked first, in the order every case-scoped writer uses — the case
   * anchor, its origin, the case, then the intent — because a terminal verdict has to withhold and
   * release the held turn in this same transaction.
   *
   * A fresh settlement re-proves the authority the result would be applied to, at the instant it would
   * be applied: the verify grant and the conversation on the locked binding, the bound kid's own
   * acceptances, the case with its immutable origin, the directory's single owner, actor and contact,
   * the still-active intent, and the revision in force *now* rather than the one the slot was counted
   * under. It applies the provider's answer only when that answer is an observation of exactly this
   * slot — same scope, same correlation, realized inside the slot's own window — so a late, foreign or
   * already-out-of-date result is recorded as `unknown` and never grants anything.
   */
  private async settleInTransaction(
    tx: ConciergeTransactionScope,
    access: ProofAccess,
    preflight: ProofPreflight,
    slot: ReservedSlot,
    observed: Exclude<FixtureProofCheckResult, { readonly kind: 'unknown' }>,
  ): Promise<SettlementDecision> {
    const locked = await this.lockedBinding(tx, access, preflight, slot.clientMessageId);
    if (locked.kind === 'refused') return locked;

    const challenge = {
      caseId: slot.caseId,
      clientMessageId: slot.clientMessageId,
      verificationId: slot.verificationId,
      challengeAlias: slot.challengeAlias,
      issueKey: slot.issueKey,
    };
    const target = await this.lockChallengeTarget(tx, slot);
    if (!(await this.activeIntentHeld(tx, preflight, challenge, target))) {
      // The case, its origin, the actor or the hold moved while the provider was answering: this
      // result was not earned under the authority that stands now, so nothing is applied to it.
      return refuse('challenge_unavailable');
    }

    const policy = await this.issuance.currentPolicyInTransaction(tx, slot.companyId);
    if (policy.kind === 'unavailable') return refuse('guard_unavailable');

    const at = this.now();
    const outcome: 'matched' | 'mismatched' | 'unknown' =
      observed.kind === 'checked' && this.observationOfSlot(slot, observed, at)
        ? observed.outcome === 'matched'
          ? 'matched'
          : 'mismatched'
        : 'unknown';

    const settled = await tx.verifications.settleApiAttempt({
      companyId: slot.companyId,
      verificationId: slot.verificationId,
      conversationId: slot.conversationId,
      clientMessageId: slot.clientMessageId,
      challengeAlias: slot.challengeAlias,
      reservationId: slot.reservationId,
      outcome,
      completedAt: utcIso(at),
      fence: { lifetimeSeconds: policy.policy.lifetimeSeconds },
    });

    switch (settled.kind) {
      case 'settled':
      case 'recorded':
      case 'superseded':
        await this.withholdInTransaction(tx, target, slot, settled.verdict, at);
        return { kind: 'settled', verdict: settled.verdict };
      case 'stale_reservation':
        return refuse('challenge_settled');
      case 'scope_mismatch':
      case 'not_found':
        return refuse('challenge_unavailable');
    }
  }

  /**
   * The bodyless retry, decided under the conversation's row locks.
   *
   * It resolves the challenge and the submission's own record; when a verdict stands it answers from
   * it, and when the slot is still waiting it hands that exact slot, and its own deadline, to the
   * recovery stage. The provider is not called here: this transaction decides nothing from the
   * provider, and the caller ends it before any lookup is asked.
   */
  private async retryInTransaction(
    tx: ConciergeTransactionScope,
    access: ProofAccess,
    preflight: ProofPreflight,
    request: ConversationProofRetryRequest,
  ): Promise<RetryDecision> {
    const companyId = preflight.companyId;
    const challenge = await tx.proof.resolveChallenge({
      companyId,
      conversationId: preflight.conversationId,
      challengeAlias: request.challengeAlias,
    });
    if (challenge === null) return refuse('challenge_unavailable');

    // The exact retry does not need the live occupied hold — a settled verdict stands even after its
    // slot was released — but it does need the same owner, address, retention and verify authority.
    const locked = await this.lockedBinding(tx, access, preflight, challenge.clientMessageId);
    if (locked.kind === 'refused') return locked;
    if (locked.binding.conversation.caseId !== challenge.caseId) return refuse('challenge_unavailable');

    const submission = await tx.proof.readSubmission({
      companyId,
      conversationId: preflight.conversationId,
      clientMessageId: challenge.clientMessageId,
      challengeAlias: challenge.challengeAlias,
      submissionId: request.submissionId,
    });
    if (submission.kind === 'pending') {
      // The counted slot this submission still holds, with the exact scope its verdict must carry and
      // the two instants that bound an observation of it. The earlier of the slot's counted deadline
      // and the challenge's persisted one is the only deadline it can be settled before.
      return {
        kind: 'recover',
        slot: {
          companyId,
          verificationId: challenge.verificationId,
          issueKey: challenge.issueKey,
          conversationId: challenge.conversationId,
          clientMessageId: challenge.clientMessageId,
          challengeAlias: challenge.challengeAlias,
          caseId: challenge.caseId,
          reservationId: submission.reservationId,
          attemptNumber: submission.attemptNumber,
          reservedAt: submission.reservedAt,
          slotExpiresAt: submission.expiresAt,
          expiresAt: new Date(
            Math.min(submission.expiresAt.getTime(), challenge.expiresAt.getTime()),
          ),
        },
      };
    }
    if (submission.kind !== 'verdict') {
      // Nothing was ever counted for this submission, or its slot was retired without a verdict. At or
      // after the challenge's own deadline neither is answered as anything but the closed challenge, so
      // a spent or unknown submission of an expired challenge is never reported as a live one.
      const at = this.now();
      if (
        !Number.isFinite(challenge.expiresAt.getTime()) ||
        at.getTime() >= challenge.expiresAt.getTime()
      ) {
        return refuse('challenge_expired');
      }
    }
    return replayedVerdict(submission, this.now(), challenge.expiresAt);
  }

  /**
   * One waiting slot, reconciled from the provider's own committed result by its own correlation.
   *
   * The slot was read by a transaction that has already ended, and the settlement is a second short
   * transaction: the session lock the caller holds is the only thing spanning them, so no row lock is
   * held across the provider read. At most one read-only lookup is asked, and a slot that has no
   * result — or whose result is not exactly this slot's — stays unresolved and is answered with
   * `temporarily_unavailable`. Nothing here presents a proof or invokes a check.
   *
   * At or after the effective deadline no result could be applied, so the slot is retired without a
   * lookup at all: the challenge cannot grant anything, and the retirement is the settlement the open
   * path would have written.
   */
  private async recover(
    access: ProofAccess,
    preflight: ProofPreflight,
    request: ConversationProofRetryRequest,
    slot: RecoverableSlot,
  ): Promise<SettlementDecision | null> {
    const at = this.now();
    if (!Number.isFinite(slot.expiresAt.getTime()) || at.getTime() >= slot.expiresAt.getTime()) {
      return this.recoveryInTransaction(access, preflight, request, slot, 'unknown');
    }

    const observation = await this.connector.lookupResult({
      companyId: slot.companyId,
      verificationId: slot.verificationId,
      issueKey: slot.issueKey,
      correlation: slot.reservationId,
    });
    if (observation.kind !== 'found') return null;
    // The comparison instant is sampled after the lookup answered, so an observation the provider
    // realized while this call waited is not mistaken for one dated in the future.
    if (!this.observationOfSlot(slot, observation, this.now())) return null;

    return this.recoveryInTransaction(
      access,
      preflight,
      request,
      slot,
      observation.outcome === 'matched' ? 'matched' : 'mismatched',
    );
  }

  /**
   * Whether the provider's record is exactly this counted slot's.
   *
   * The scalar identities and the opaque correlation are compared with the slot that was reserved, and
   * so is the instant the result was realized: a result older than the slot did not belong to it, one
   * realized at or after its deadline is out of date, and one dated in the future is not an
   * observation this process may settle from. Any of those is left unresolved, never applied.
   */
  private observationOfSlot(slot: ObservationBoundSlot, observation: SlotObservation, at: Date): boolean {
    const observedAt = observation.observedAt;
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) return false;
    return (
      observation.companyId === slot.companyId &&
      observation.verificationId === slot.verificationId &&
      observation.issueKey === slot.issueKey &&
      observation.correlation === slot.reservationId &&
      observedAt.getTime() >= slot.reservedAt.getTime() &&
      observedAt.getTime() < slot.expiresAt.getTime() &&
      observedAt.getTime() <= at.getTime()
    );
  }

  /**
   * The recovery settlement: one short transaction that re-reads every authority before it applies a
   * committed result, or retires a slot that can no longer be answered.
   *
   * The verify grant, the conversation and its case, the challenge's own committed scope and the
   * submission's exact still-pending reservation are re-read under this transaction's locks; while the
   * slot's window is still open the case, its origin and the trusted target are re-proved too, so a
   * result is only ever applied to the authority it was earned under. The settlement presents the
   * revision in force now, and the store fences the verdict with the effective deadline. A submission
   * another process settled in the meantime is answered from the verdict it now holds, so the one
   * stable outcome is written once.
   */
  private async recoveryInTransaction(
    access: ProofAccess,
    preflight: ProofPreflight,
    request: ConversationProofRetryRequest,
    slot: RecoverableSlot,
    outcome: 'matched' | 'mismatched' | 'unknown',
  ): Promise<SettlementDecision> {
    return this.store.transaction(preflight.companyId, async (tx) => {
      const companyId = preflight.companyId;
      const challenge = await tx.proof.resolveChallenge({
        companyId,
        conversationId: preflight.conversationId,
        challengeAlias: request.challengeAlias,
      });
      if (challenge === null) return refuse('challenge_unavailable');
      if (challenge.verificationId !== slot.verificationId || challenge.issueKey !== slot.issueKey) {
        return refuse('challenge_unavailable');
      }

      const locked = await this.lockedBinding(tx, access, preflight, challenge.clientMessageId);
      if (locked.kind === 'refused') return locked;
      if (locked.binding.conversation.caseId !== challenge.caseId) return refuse('challenge_unavailable');

      const submission = await tx.proof.readSubmission({
        companyId,
        conversationId: preflight.conversationId,
        clientMessageId: challenge.clientMessageId,
        challengeAlias: challenge.challengeAlias,
        submissionId: request.submissionId,
      });
      if (submission.kind === 'verdict') {
        // Another pass settled this exact submission first: its verdict is the answer, and the
        // withholding that belongs to it was applied by the transaction that wrote it.
        return { kind: 'settled', verdict: submission.verdict };
      }
      if (submission.kind === 'spent') return refuse('submission_spent');
      if (submission.kind === 'absent') return refuse('challenge_unavailable');
      if (
        submission.reservationId !== slot.reservationId ||
        submission.attemptNumber !== slot.attemptNumber ||
        submission.expiresAt.getTime() !== slot.slotExpiresAt.getTime()
      ) {
        return refuse('challenge_unavailable');
      }

      const at = this.now();
      const open = Number.isFinite(slot.expiresAt.getTime()) && at.getTime() < slot.expiresAt.getTime();
      const target = await this.lockChallengeTarget(tx, slot);
      if (open) {
        // Nothing is granted from a case, an origin, an actor or a contact that has moved since the
        // slot was counted: the whole target is re-proved before a result can be applied.
        const held = await this.activeIntentHeld(tx, preflight, challenge, target);
        if (!held) return refuse('challenge_unavailable');
      }

      const policy = await this.issuance.currentPolicyInTransaction(tx, companyId);
      if (policy.kind === 'unavailable') return refuse('guard_unavailable');

      const settled = await tx.verifications.settleApiAttempt({
        companyId,
        verificationId: slot.verificationId,
        conversationId: slot.conversationId,
        clientMessageId: slot.clientMessageId,
        challengeAlias: slot.challengeAlias,
        reservationId: slot.reservationId,
        outcome,
        completedAt: utcIso(at),
        fence: { lifetimeSeconds: policy.policy.lifetimeSeconds },
      });

      switch (settled.kind) {
        case 'settled':
        case 'recorded':
        case 'superseded':
          await this.withholdInTransaction(tx, target, slot, settled.verdict, at);
          return { kind: 'settled', verdict: settled.verdict };
        case 'stale_reservation':
          return refuse('challenge_settled');
        case 'scope_mismatch':
        case 'not_found':
          return refuse('challenge_unavailable');
      }
    });
  }

  /**
   * Close the original turn of a challenge that ended without a success.
   *
   * A `locked` (final mismatch) or `expired` verdict ends the challenge, and the plan's rule is that
   * the turn is then closed with audited withholding, its slot released and no implicit renewal — in
   * the same transaction as the settlement, so neither half can commit alone. The intent is terminated
   * at its exact live stage and generation, the withheld event is appended under an id derived from
   * the settled submission, the held link and the occupied turn are released for exactly this `M`, and
   * a challenge record still waiting is retired as expired at the deadline and abandoned before it.
   * Everything else — a mismatch with attempts left, an unknown result, a verified grant — leaves the
   * turn exactly as it stands, and an intent this transaction finds already terminal has already been
   * withheld.
   */
  private async withholdInTransaction(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent | null,
    slot: SettledSlot,
    verdict: ApiProofVerdict,
    at: Date,
  ): Promise<void> {
    if (verdict.result !== 'locked' && verdict.result !== 'expired') return;
    if (intent === null) return;
    // The four facts of the withdrawal — the terminal stage at this exact generation, the opaque
    // event, the held link and record of an active challenge, and the occupied turn — are written by
    // the one shared rule retention closes an expired challenge with, so a settlement and a
    // retirement can never disagree about what ending a challenge means.
    await withholdTerminalIntent(tx, {
      intent,
      eventId: withheldEventId(slot.companyId, slot.verificationId, verdict.submissionRef),
      at,
    });
  }

  /** The challenge's own case anchor, origin, case and intent, locked in the order writers use. */
  private async lockChallengeTarget(
    tx: ConciergeTransactionScope,
    slot: SettledSlot,
  ): Promise<IssuanceIntent | null> {
    const target = await tx.issuance.lockTarget({
      companyId: slot.companyId,
      conversationId: slot.conversationId,
      clientMessageId: slot.clientMessageId,
      caseId: slot.caseId,
    });
    return target.intent;
  }

  /**
   * One completion transaction, under the session lock the caller already holds.
   *
   * It is idempotent by its own facts: a completion that already moved `completed` is answered as a
   * replay only when the link and the deterministic event stand for exactly this grant, so a second
   * completer never writes a second success.
   *
   * Two kinds of fact are kept apart here, and that separation is the point of this method. The
   * *history* is proved from what the settlement wrote and never withdrawn: the completion's tuple, its
   * slot and grant instant, the challenge's own record and success reference, the case and its
   * immutable origin, and the stored issuance that names this challenge. The *live eligibility* of the
   * grant — the current trusted target, the revision in force and the clock — decides one thing only:
   * whether the continuation this completion queues may run. A grant that has ended is repaired
   * exactly, at its own instant, and its continuation is retired instead.
   */
  private async completionInTransaction(
    tx: ConciergeTransactionScope,
    caller: CompletionCaller,
    preflight: ProofPreflight,
    challengeAlias: string,
  ): Promise<CompletionDecision> {
    const companyId = preflight.companyId;
    const challenge = await tx.proof.resolveChallenge({
      companyId,
      conversationId: preflight.conversationId,
      challengeAlias,
    });
    if (challenge === null) return completionPaused('completion_absent');

    // The conversation this completion belongs to, locked in the module's fixed order. A presented
    // credential re-proves its whole binding — principal, kid, `verify` scope, conversation and the
    // receipt of the exact `M`; the app's own repair locks the same conversation row from the durable
    // principal, owner and address its scan read, and re-proves everything below from the rows.
    let conversation: IntakeConversation;
    if (caller.kind === 'presented') {
      const locked = await this.lockedBinding(tx, caller.access, preflight, challenge.clientMessageId);
      if (locked.kind === 'refused') return completionPaused('binding_changed');
      conversation = locked.binding.conversation;
    } else {
      const durable = await this.durableConversation(tx, preflight);
      if (durable === null) return completionPaused('binding_changed');
      conversation = durable;
    }

    const key = {
      companyId,
      conversationId: preflight.conversationId,
      clientMessageId: challenge.clientMessageId,
      challengeAlias: challenge.challengeAlias,
    };
    const completion = await tx.proof.lockCompletion(key);
    if (completion === null) return completionPaused('completion_absent');
    if (completion.state === 'retired') return completionPaused('completion_retired');

    // The exact binding of the grant: the completion's own tuple, the challenge's record, the success
    // reference the store wrote with it and the instant it was applied at.
    if (
      completion.verificationId !== challenge.verificationId ||
      completion.caseId !== challenge.caseId ||
      completion.conversationId !== challenge.conversationId ||
      completion.clientMessageId !== challenge.clientMessageId ||
      completion.challengeAlias !== challenge.challengeAlias
    ) {
      return completionPaused('verification_mismatch');
    }
    const verification = await tx.verifications.findById(companyId, completion.verificationId);
    if (
      verification === null ||
      verification.caseId !== completion.caseId ||
      verification.status !== 'succeeded' ||
      verification.completedAt === undefined ||
      Date.parse(verification.completedAt) !== completion.grantedAt.getTime()
    ) {
      return completionPaused('verification_mismatch');
    }

    // The persisted verdict of exactly this grant is what the acknowledgement is pinned to: a
    // completion is only ever the history of this slot's own `verified` slot. A presented caller names
    // its exact `S`, and the success has to belong to exactly that submission, compared against the
    // derivation the store wrote it with. The app's own repair has no `S` and no credential to mint
    // one from: it names the completion's own recorded reference, which is the identity the settlement
    // wrote for that submission.
    let verdict: ApiProofVerdict;
    if (caller.kind === 'presented') {
      const earnedByThisSubmission = await tx.verifications.hasSuccessfulProofSubmission({
        companyId,
        verificationId: completion.verificationId,
        submissionId: caller.submissionId,
      });
      if (!earnedByThisSubmission) return completionPaused('verification_mismatch');

      const submission = await tx.proof.readSubmission({
        companyId,
        conversationId: preflight.conversationId,
        clientMessageId: challenge.clientMessageId,
        challengeAlias: challenge.challengeAlias,
        submissionId: caller.submissionId,
      });
      if (submission.kind !== 'verdict' || submission.verdict.result !== 'verified') {
        return completionPaused('verification_mismatch');
      }
      verdict = submission.verdict;
    } else {
      const standing = await tx.proof.readVerdictForRef({
        companyId,
        verificationId: completion.verificationId,
        submissionRef: completion.submissionRef,
      });
      if (standing === null || standing.result !== 'verified') {
        return completionPaused('verification_mismatch');
      }
      verdict = standing;
    }
    // Any other slot, attempt, alias, reference or settled instant is a different grant, and nothing is
    // acknowledged for it.
    if (
      verdict.verificationId !== completion.verificationId ||
      verdict.submissionRef !== completion.submissionRef ||
      verdict.reservationId !== completion.reservationId ||
      verdict.attemptNumber !== completion.attemptNumber ||
      verdict.challengeAlias !== completion.challengeAlias ||
      verdict.settledAt.getTime() !== completion.grantedAt.getTime()
    ) {
      return completionPaused('verification_mismatch');
    }

    // The case this grant belongs to, and its immutable origin: a grant is history for the case that
    // earned it and for no other.
    const serviceCase = await tx.cases.findById(companyId, completion.caseId);
    const origin = await tx.origin.read(companyId, completion.caseId);
    if (
      serviceCase === null ||
      origin === null ||
      origin.origin !== 'conversations_v1' ||
      origin.classification !== 'proven' ||
      origin.capability !== 'read_and_handoff'
    ) {
      return completionPaused('case_unproven');
    }

    // The issuance that granted this challenge: the stored intent of this exact `(C, M)` still has to
    // name the verification that succeeded. That is an immutable fact of the issuance, required of a
    // repair exactly as of a live acknowledgement, and it is not a current-authority judgement.
    const target = await tx.issuance.lockTarget({
      companyId,
      conversationId: completion.conversationId,
      clientMessageId: completion.clientMessageId,
      caseId: completion.caseId,
    });
    if (target.intent === null || target.intent.verificationId !== completion.verificationId) {
      return completionPaused('case_unproven');
    }

    const at = this.now();
    // Current target, current revision and the clock decide one thing here: whether the continuation
    // this completion queues may run. They can neither withhold the history nor turn a closed window
    // into an open one — an unprovable or unavailable judgement is simply not live.
    //
    // The challenge's configured window is not the only deadline a continuation has to survive: the
    // admission's own 24-hour recovery window and the conversation's 30-day retirement are judged
    // here too, so a repair that runs after either one records the same history and retires the
    // continuation it queues instead of granting work past a deadline retention has closed.
    const live =
      (await this.liveGrantInTransaction(
        tx,
        target.intent,
        verification.startedAt,
        verification.expiresAt,
        verdict,
        at,
      )) &&
      (await this.retentionLeavesGrantLive(tx, preflight, conversation, completion.clientMessageId, at));

    // The exact channel the challenge was delivered on: the conversation's own stored address, linked
    // as of the grant instant so a repair after the deadline still records when it was earned.
    const channelAddress = { channel: CHANNEL, address: conversation.address } as const;
    const linked = await tx.cases.linkChannel({
      companyId,
      caseId: completion.caseId,
      channelAddress,
      verificationId: completion.verificationId,
      linkedAt: utcIso(completion.grantedAt),
    });
    const link = linked.linkedChannels.find(
      (entry) =>
        entry.channelAddress.channel === channelAddress.channel &&
        entry.channelAddress.address === channelAddress.address,
    );
    if (link === undefined || link.verificationId !== completion.verificationId) {
      // Another verification's link already holds this channel for this case. That is somebody else's
      // proof, so it can never be this grant's history, and nothing this transaction wrote may stand.
      throw new CompletionRollback('link_mismatch');
    }

    // The one deterministic success event. Its id is derived from the company, the challenge and the
    // submission the grant was earned by, and the append compares every fact of the row it finds.
    const appendExact = tx.audit.appendExact;
    if (appendExact === undefined) throw new CompletionRollback('audit_unavailable');
    const appended = await appendExact.call(tx.audit, {
      contractVersion: CONTRACT_VERSION,
      eventId: identityVerifiedEventId(companyId, completion.verificationId, completion.submissionRef),
      companyId,
      caseId: completion.caseId,
      occurredAt: utcIso(completion.grantedAt),
      kind: 'identity_verified',
      actorId: verification.subjectActorId,
      details: {
        verificationId: completion.verificationId,
        submissionRef: completion.submissionRef,
        attemptNumber: completion.attemptNumber,
        channel: CHANNEL,
        expiresAt: verification.expiresAt,
      },
    });
    if (appended.kind === 'conflict') throw new CompletionRollback('audit_conflict');

    if (completion.state === 'completed') {
      // A completed grant is a replay by its own facts: the link and the event above are its own, and
      // the continuation it queued stands exactly once. The window decides one thing here too, and it
      // decides it the same way as on the branch below: a replay read after that window closed is
      // history, so no runnable continuation is disclosed and the caller is told nothing live.
      const existing = await tx.proof.enqueueContinuation({
        companyId,
        conversationId: completion.conversationId,
        clientMessageId: completion.clientMessageId,
        challengeAlias: completion.challengeAlias,
        caseId: completion.caseId,
        at,
      });
      return {
        kind: 'completed',
        caseId: completion.caseId,
        completed: false,
        continuationQueued: live && existing.continuation.state === 'queued',
        historyOnly: !live,
      };
    }

    const marked = await tx.proof.markComplete({
      companyId,
      conversationId: completion.conversationId,
      clientMessageId: completion.clientMessageId,
      challengeAlias: completion.challengeAlias,
      at,
    });
    if (marked === null) throw new CompletionRollback('completion_conflict');

    const continuation = await tx.proof.enqueueContinuation({
      companyId,
      conversationId: completion.conversationId,
      clientMessageId: completion.clientMessageId,
      challengeAlias: completion.challengeAlias,
      caseId: completion.caseId,
      at,
    });

    // The grant is only live while its own applied deadline has not passed. A repair after it records
    // the history and retires the continuation it just queued: no later effect may run for a window
    // that has closed, and the historical audit still stands.
    if (!live) {
      await tx.proof.retireContinuation({
        companyId,
        conversationId: completion.conversationId,
        clientMessageId: completion.clientMessageId,
        challengeAlias: completion.challengeAlias,
        at,
      });
    }

    // Every write this completion owns now stands in this transaction and none of it is committed:
    // this is the last instant before the transaction returns. A fixture acceptance run stops a
    // dedicated completer here, and the aborted transaction leaves the completion outstanding with no
    // link, no event, no move and no continuation — the state a completer that died mid-commit leaves,
    // which the exact retry repairs from the persisted verdict. A completion that had already moved
    // `completed` answered as a replay above and never reaches this point.
    if (this.seams.beforeCompletionCommit !== undefined) {
      await this.seams.beforeCompletionCommit({
        verificationId: completion.verificationId,
        reservationId: completion.reservationId,
        attemptNumber: completion.attemptNumber,
      });
    }

    return {
      kind: 'completed',
      caseId: completion.caseId,
      completed: true,
      continuationQueued: live && continuation.continuation.state === 'queued',
      historyOnly: !live,
    };
  }

  /** The completion of one grant, in a transaction of its own under the held lock. */
  private async runCompletion(
    caller: CompletionCaller,
    preflight: ProofPreflight,
    challengeAlias: string,
  ): Promise<CompletionDecision> {
    try {
      return await this.store.transaction(preflight.companyId, (tx) =>
        this.completionInTransaction(tx, caller, preflight, challengeAlias),
      );
    } catch (error) {
      // The completion's own rollback is the typed pause, answered from the rows the caller holds;
      // anything else is a failure the caller above answers as recoverable.
      if (error instanceof CompletionRollback) return completionPaused(error.reason);
      throw error;
    }
  }

  /**
   * Whether the grant one completion records is still live at this instant.
   *
   * Three judgements have to hold together, on the rows this transaction locked: the challenge's stored
   * issuance is still active and carries no terminal instant, the current trusted target still
   * re-proves it, and a readable revision in force still leaves the grant inside the earliest of its
   * three deadlines. None of them can withhold the history this completion records, so an unprovable
   * target, an unreadable revision and a closed window all answer `false` and nothing more.
   */
  private async liveGrantInTransaction(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
    startedAt: string,
    expiresAt: string,
    verdict: ApiProofVerdict,
    at: Date,
  ): Promise<boolean> {
    if (intent.state !== 'active' || intent.terminalAt !== null || intent.activatedAt === null) {
      return false;
    }
    const revalidated = await this.issuance.revalidateInTransaction(tx, intent);
    if (revalidated.kind !== 'held') return false;
    const policy = await this.issuance.currentPolicyInTransaction(tx, intent.companyId);
    if (policy.kind === 'unavailable') return false;
    return this.grantIsLive(startedAt, expiresAt, verdict, policy.policy.lifetimeSeconds, at);
  }

  /**
   * The conversation one durable completion belongs to, locked in the order every writer takes it.
   *
   * The app's repair pass has no credential to judge: the principal, the owner and the private address
   * are the internal facts of the conversation itself, read from the row the scan joined, and the lock
   * is taken through exactly that tuple — so a candidate whose conversation moved is answered as a
   * binding change instead of acting on a row it cannot prove. A retired conversation is returned as it
   * stands: its history is still history, and the caller never reads, replies or grants anything.
   */
  private async durableConversation(
    tx: ConciergeTransactionScope,
    preflight: ProofPreflight,
  ): Promise<IntakeConversation | null> {
    const conversation = await tx.intake.lockCaseConversation({
      companyId: preflight.companyId,
      principalId: preflight.principalId,
      ownerId: preflight.ownerId,
      conversationId: preflight.conversationId,
      address: preflight.address,
    });
    if (conversation === null) return null;
    if (
      conversation.companyId !== preflight.companyId ||
      conversation.conversationId !== preflight.conversationId ||
      conversation.principalId !== preflight.principalId ||
      conversation.ownerId !== preflight.ownerId
    ) {
      return null;
    }
    return conversation;
  }

  /**
   * Whether Conversations retention still leaves this exact admission open for a live continuation.
   *
   * The challenge's configured proof window is one deadline and not the whole answer. The recovery
   * window the receipt was admitted under ends 24 hours after acceptance, and the conversation itself
   * is retired 30 days after it was created; either one closes the admission whatever the separately
   * configured window still says. Both are judged on the rows this transaction already holds — the
   * conversation it locked and the receipt of exactly this `M` — so a repair that runs after a
   * deadline records its history and retires the continuation it queues, and a completion that a
   * still-open proof window would otherwise have carried forward cannot revive a closed admission.
   *
   * A conversation that is retired or past its deadline, and a receipt that is absent, spent or past
   * its own deadline, all answer `false` and nothing more: this is a liveness judgement, never a
   * withholding, so no row here is written by asking.
   */
  private async retentionLeavesGrantLive(
    tx: ConciergeTransactionScope,
    preflight: ProofPreflight,
    conversation: IntakeConversation,
    clientMessageId: string,
    at: Date,
  ): Promise<boolean> {
    if (conversation.retiredAt !== null) return false;
    if (conversation.retireAt.getTime() <= at.getTime()) return false;
    const receipt = await tx.intake.readReceipt({
      companyId: preflight.companyId,
      principalId: preflight.principalId,
      conversationId: preflight.conversationId,
      clientMessageId,
    });
    if (receipt === null) return false;
    return isLiveReceipt(receipt, at);
  }

  /**
   * The locked binding every proof step re-reads, in the module's fixed order.
   *
   * The verify scope is judged on the rows this lock read, at a fresh instant: a credential that lost
   * `conversations_verify` while the call waited is refused. The receipt's own kid is deliberately not
   * read for authority here — a verify-only credential settles and repairs its exact proof even after
   * that kid was revoked, and settling is not a use of its send or read scope.
   */
  private async lockedBinding(
    tx: ConciergeTransactionScope,
    access: ProofAccess,
    preflight: ProofPreflight,
    clientMessageId: string,
  ): Promise<LockedBindingResult> {
    const binding = await tx.intake.lockWorkBinding({
      companyId: preflight.companyId,
      endpoint: access.access.endpoint,
      principalId: access.access.principalId,
      kidId: access.access.kidId,
      ownerId: preflight.ownerId,
      conversationId: preflight.conversationId,
      clientMessageId,
      address: preflight.address,
    });
    if (binding.kind === 'credential_not_found') {
      return { kind: 'refused', outcome: conversationFailure('invalid_credential', 'unknown_kid') };
    }
    if (binding.kind === 'conversation_not_found') {
      return { kind: 'refused', outcome: conversationFailure('not_found', 'conversation_not_found') };
    }
    const { principal, kid, conversation, receipt, turn } = binding;
    const at = this.now();
    const refusedGrant = lockedGrantRefusal(principal, kid, VERIFY_SCOPE, at);
    if (refusedGrant !== null) return { kind: 'refused', outcome: refusedGrant };
    const refusedConversation = lockedConversationRefusal(conversation, at);
    if (refusedConversation !== null) return { kind: 'refused', outcome: refusedConversation };
    if (receipt === null) return refuse('challenge_unavailable');
    return { kind: 'locked', binding: { principal, kid, conversation, receipt, turn } };
  }

  /**
   * The active issuance intent of this challenge, re-proved against the challenge's own binding.
   *
   * The case, its immutable origin and the trusted target are then re-proved by the issuance service's
   * own judgement: a case that moved, was claimed, paused or lost its single owner, actor or contact is
   * refused before a code is ever checked.
   */
  private async activeIntent(
    tx: ConciergeTransactionScope,
    preflight: ProofPreflight,
    challenge: {
      readonly caseId: string;
      readonly clientMessageId: string;
      readonly verificationId: string;
      readonly challengeAlias: string;
      readonly issueKey: string;
    },
  ): Promise<IssuanceIntent | null> {
    const target = await tx.issuance.lockTarget({
      companyId: preflight.companyId,
      conversationId: preflight.conversationId,
      clientMessageId: challenge.clientMessageId,
      caseId: challenge.caseId,
    });
    return (await this.activeIntentHeld(tx, preflight, challenge, target.intent)) ? target.intent : null;
  }

  /**
   * The same judgement on an intent the caller's transaction already locked.
   *
   * It is the one place the challenge's active binding is decided, so the reservation, the recovery
   * settlement and anything that re-proves a challenge cannot drift apart.
   */
  private async activeIntentHeld(
    tx: ConciergeTransactionScope,
    preflight: ProofPreflight,
    challenge: {
      readonly caseId: string;
      readonly clientMessageId: string;
      readonly verificationId: string;
      readonly challengeAlias: string;
      readonly issueKey: string;
    },
    intent: IssuanceIntent | null,
  ): Promise<boolean> {
    if (
      intent === null ||
      intent.state !== 'active' ||
      intent.activatedAt === null ||
      intent.verificationId !== challenge.verificationId ||
      intent.challengeAlias !== challenge.challengeAlias ||
      intent.issueKey !== challenge.issueKey ||
      intent.caseId !== challenge.caseId ||
      intent.companyId !== preflight.companyId ||
      intent.conversationId !== preflight.conversationId ||
      intent.clientMessageId !== challenge.clientMessageId
    ) {
      return false;
    }
    const revalidated = await this.issuance.revalidateInTransaction(tx, intent);
    return revalidated.kind === 'held';
  }

  /**
   * The public answer of one settled verdict.
   *
   * `verified` is only ever returned after the completion that proves it committed: a completion that
   * could not be written is a recoverable 503, and the exact retry repairs it from the same slot.
   * `expired` is only the in-flight answer; `inFlight` is what tells the two requests apart.
   */
  private async verdictOutcome(
    access: ProofAccess,
    preflight: ProofPreflight,
    request: ConversationProofRetryRequest,
    verdict: ApiProofVerdict,
    inFlight: boolean,
  ): Promise<ConversationProofOutcome> {
    // The verdict, its completion and its withholding are already committed at this instant: this is
    // the only place a fixture run can stop a process with a result that outlived the call that wrote
    // it, and it is handed the settled identity rather than anything a caller supplied.
    if (this.seams.afterSettlementCommitted !== undefined) {
      await this.seams.afterSettlementCommitted({
        verificationId: verdict.verificationId,
        reservationId: verdict.reservationId,
        attemptNumber: verdict.attemptNumber,
        result: verdict.result,
      });
    }
    if (verdict.result === 'verified') {
      // The acknowledgement is written by the same completer the dedicated entry calls, from the
      // credential this caller presented and the exact `S` it submitted.
      const caller: CompletionCaller = {
        kind: 'presented',
        access,
        submissionId: request.submissionId,
      };
      const completed = await this
        .runCompletion(caller, preflight, request.challengeAlias)
        .catch(() => null);
      if (completed === null || completed.kind === 'paused') {
        return conversationFailure('temporarily_unavailable', 'completion_unavailable', {
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        });
      }
      if (completed.historyOnly) {
        // The history of this exact grant stands, but the window it belongs to has closed: an expired
        // grant authorizes nothing, so the answer is the same refusal a closed challenge gets and never
        // the live `verified`. The slot, the verdict and the audit event stay exactly as they are.
        return conversationFailure('verification_unavailable', 'challenge_expired');
      }
      return verdictAnswer(preflight, request, 'verified');
    }
    if (verdict.result === 'mismatched' || verdict.result === 'locked') {
      return verdictAnswer(preflight, request, verdict.result);
    }
    if (verdict.result === 'expired') {
      // In flight it is this request's own check crossing the deadline, which is the standing verdict it
      // is answered with. Every later bodyless retry of the same submission is refused instead, with the
      // expired-challenge code: a closed challenge grants nothing and is never reported as unknown.
      return inFlight
        ? verdictAnswer(preflight, request, 'expired')
        : conversationFailure('verification_unavailable', 'challenge_expired');
    }
    return conversationFailure('verification_unavailable', 'challenge_unavailable');
  }

  /**
   * Whether a verified grant is still inside every deadline that bounds it.
   *
   * Three bounds are compared and the earliest wins: the instant the verdict was applied against (the
   * store already tightened it to the record's own, the slot's and the issuance's), the record's own
   * expiry, and the lifetime in force now measured from the challenge's own start, so a revision
   * published after the grant closes a window it would have widened. An unreadable instant is a closed
   * window, never an open one.
   */
  private grantIsLive(
    startedAt: string,
    expiresAt: string,
    verdict: ApiProofVerdict,
    lifetimeSeconds: number,
    at: Date,
  ): boolean {
    const started = Date.parse(startedAt);
    const current = Number.isFinite(started) ? started + lifetimeSeconds * 1000 : Number.NaN;
    const deadline = Math.min(Date.parse(expiresAt), verdict.effectiveExpiresAt.getTime(), current);
    return Number.isFinite(deadline) && at.getTime() < deadline;
  }

  /** A failure below the transaction boundary: a race is answered retryably, nothing else is. */
  private proofFailure(error: unknown): ConversationFailure {    if (isRetryableRace(error) || error instanceof TerminalWithholdingRollback) {
      return conversationFailure('temporarily_unavailable', 'serialization_conflict', {
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      });
    }
    return conversationFailure('temporarily_unavailable', 'persistence_unavailable', {
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    });
  }

  /**
   * A completion that did not settle. Its own rollback is the typed pause, answered with the rows the
   * caller holds; anything else is the recoverable unavailability the exact retry repairs from the
   * same committed slot.
   */
  private completionFailed(
    preflight: ProofPreflight,
    request: ConversationProofRetryRequest,
    error: unknown,
  ): ConversationProofCompletionOutcome {
    if (error instanceof CompletionRollback) {
      return completionOutcome(preflight, request, completionPaused(error.reason));
    }
    return conversationFailure('temporarily_unavailable', 'completion_unavailable', {
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    });
  }
}

/**
 * The one deterministic event id of a verified submission's success.
 *
 * It is derived from the facts that granted it — the company, the challenge and the submission the
 * store recorded — so every completer of the same grant derives the same id in every process, and a
 * different grant derives a different one.
 */
export function identityVerifiedEventId(
  companyId: string,
  verificationId: string,
  submissionRef: string,
): string {
  return deterministicUuid(
    `teekirol.conversations.identity-verified:${companyId}:${verificationId}:${submissionRef}`,
  );
}

/**
 * The one deterministic event id of a terminal settlement's withholding.
 *
 * A challenge ends once, so the withholding of its held turn is one historical fact about the
 * submission that ended it: every process derives the same id, and a second append finds the row that
 * stands instead of writing a second withdrawal.
 */
export function withheldEventId(
  companyId: string,
  verificationId: string,
  submissionRef: string,
): string {
  return deterministicUuid(
    `teekirol.conversations.verification-withheld:${companyId}:${verificationId}:${submissionRef}`,
  );
}

/**
 * The one deterministic event id of a held turn's terminal withholding.
 *
 * A held continuation is closed once, so its withholding is one historical fact about the exact `(C, M, H)`
 * that earned it: every process derives the same id, and a second append finds the row that stands instead
 * of writing a second withdrawal. The domain is this reply's own, so it can never collide with the
 * withholding a settled submission records.
 */
export function heldReplyWithheldEventId(input: {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
}): string {
  return deterministicUuid(
    `teekirol.conversations.held-reply-withheld:${input.companyId}:${input.conversationId}:${input.clientMessageId}:${input.challengeAlias}`,
  );
}

/** The public verdict, once it is the one this submission is answered with. */
function verdictAnswer(
  preflight: ProofPreflight,
  request: ConversationProofRetryRequest,
  outcome: ConversationProofVerdictOutcome['outcome'],
): ConversationProofVerdictOutcome {
  return {
    ok: true,
    kind: 'verdict',
    status: 200,
    conversationId: preflight.conversationId,
    challengeAlias: request.challengeAlias,
    submissionId: request.submissionId,
    outcome,
  };
}

/**
 * What a stored submission state answers the bodyless retry with.
 *
 * A stable verdict answers within its own effective deadline and is refused at or after it — an
 * earlier `mismatched` stays `mismatched` even after another submission locks the challenge — a spent
 * slot and a missing binding are refused, and a still-waiting slot is never answered here: it is
 * handed to the recovery stage, which is the only one that may reconcile it. Nothing is reconstructed
 * from a later attempt count.
 */
function replayedVerdict(
  submission: Exclude<ProofSubmissionState, { readonly kind: 'pending' }>,
  at: Date,
  scopeExpiresAt: Date,
): RetryDecision {
  switch (submission.kind) {
    case 'verdict': {
      const verdict = submission.verdict;
      if (verdict.result === 'verified' || verdict.result === 'mismatched' || verdict.result === 'locked') {
        const deadline = Math.min(verdict.effectiveExpiresAt.getTime(), scopeExpiresAt.getTime());
        return Number.isFinite(deadline) && at.getTime() < deadline
          ? { kind: 'settled', verdict }
          : refuse('challenge_expired');
      }
      return refuse(verdict.result === 'expired' ? 'challenge_expired' : 'submission_spent');
    }
    case 'spent':
      return refuse('submission_spent');
    case 'absent':
      return refuse('challenge_unavailable');
  }
}

/** The accepted proof, trimmed, or `null` when it is not the ordinary contract's shape. */
function offeredProof(proof: unknown): string | null {
  if (typeof proof !== 'string') return null;
  // The bound is measured before trimming, on UTF-16 units, and the emptiness after it.
  if (proof.length < 1 || proof.length > PROOF_MAX_UNITS) return null;
  const trimmed = proof.trim();
  return trimmed === '' ? null : trimmed;
}

/** The three public identifier shapes, judged before anything is read. */
function shapeFailure(
  request: ConversationProofRetryRequest,
): Extract<ConversationFailure, { readonly ok: false }> | null {
  if (!isCanonicalUuidV4(request.conversationId)) {
    return conversationFailure('invalid_request', 'malformed_conversation_id');
  }
  if (!isCanonicalUuidV4(request.challengeAlias)) {
    return conversationFailure('invalid_request', 'malformed_challenge_alias');
  }
  if (!isCanonicalUuidV4(request.submissionId)) {
    return conversationFailure('invalid_request', 'malformed_submission_id');
  }
  return null;
}

/**
 * A refusal any of this module's decision shapes carries.
 *
 * Every short transaction answers with the same shape — `refused` and a bounded failure — so one
 * helper keeps the wrapper and the failure together and the call sites read as the decision they make.
 */
function refuse(reason: ConversationFailureReason): {
  readonly kind: 'refused';
  readonly outcome: ConversationFailure;
} {
  return { kind: 'refused', outcome: refused(reason) };
}

/** A refusal of the proof path: `409 verification_unavailable` for every stale or spent answer. */
function refused(reason: ConversationFailureReason): Extract<ConversationFailure, { readonly ok: false }> {
  switch (reason) {
    case 'challenge_expired':
    case 'challenge_settled':
    case 'submission_spent':
      return conversationFailure('verification_unavailable', reason);
    case 'verification_pending':
      return conversationFailure('temporarily_unavailable', reason, {
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      });
    case 'guard_unavailable':
      return conversationFailure('temporarily_unavailable', reason, {
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      });
    case 'serialization_conflict':
      return conversationFailure('temporarily_unavailable', reason, {
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      });
    default:
      return conversationFailure('verification_unavailable', reason);
  }
}

function completionPaused(reason: ConversationProofPause): CompletionDecision {
  return { kind: 'paused', reason };
}

function completionOutcome(
  preflight: ProofPreflight,
  request: ConversationProofRetryRequest,
  decided: CompletionDecision,
): ConversationProofCompletionOutcome {
  if (decided.kind === 'paused') {
    return {
      ok: true,
      kind: 'paused',
      conversationId: preflight.conversationId,
      challengeAlias: request.challengeAlias,
      submissionId: request.submissionId,
      reason: decided.reason,
    };
  }
  return {
    ok: true,
    kind: 'completed',
    conversationId: preflight.conversationId,
    challengeAlias: request.challengeAlias,
    submissionId: request.submissionId,
    caseId: decided.caseId,
    completed: decided.completed,
    continuationQueued: decided.continuationQueued,
  };
}

/**
 * The instant one continuation paused `attemptCount` times is next due at.
 *
 * It is a pure function of the count and the instant the pause was decided, so two processes that pause
 * the same row at the same instant derive the same schedule: the base doubles with each counted pause up
 * to a fixed number of doublings, and the cap bounds every wait however many pauses a row collects. No
 * randomness and no jitter are involved, so a schedule is reproducible from the row alone.
 */
function continuationPauseDueAt(at: Date, attemptCount: number): Date {
  const doublings = Math.min(Math.max(attemptCount, 1), CONTINUATION_PAUSE_MAX_DOUBLINGS) - 1;
  const delay = Math.min(CONTINUATION_PAUSE_BASE_MS * 2 ** doublings, CONTINUATION_PAUSE_MAX_MS);
  return new Date(at.getTime() + delay);
}

/** One whole integer option, or its default; anything else is a construction fault. */
function boundedScanLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SCAN_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SCAN_LIMIT) {
    throw new TypeError(`the proof continuation scan limit must be an integer between 1 and ${MAX_SCAN_LIMIT}`);
  }
  return value;
}

/** A genuine race: two writers of one unique row, or a transaction PostgreSQL aborted. */
function isRetryableRace(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '40001' || code === '40P01' || code === '23505' || code === 'P2002' || code === 'P2034';
}

/**
 * The completion's own rollback: nothing it wrote may stand for a grant it could not prove.
 *
 * It carries the bounded reason rather than an outcome: the rows a completion names — the conversation
 * and the challenge — are known to the caller that opened the transaction, so the answer is assembled
 * there and this error only has to stop the commit.
 */
class CompletionRollback extends Error {
  readonly reason: ConversationProofPause;

  constructor(reason: ConversationProofPause) {
    super('the proof completion was rolled back');
    this.name = 'CompletionRollback';
    this.reason = reason;
  }
}

/**
 * One part of a held reply's commit did not take.
 *
 * The reply's row, its transcript stamp, the finished continuation and the released held turn are one
 * unit: when the stamp or the continuation move refuses, this is thrown so the caller's transaction rolls
 * back. The next pass then reads the continuation as it still stands — queued — and drafts again, instead
 * of leaving a stored reply nobody may read or a released turn whose reply never committed.
 */
class HeldReplyRollback extends Error {
  constructor() {
    super('the held reply could not commit with its transcript member and release');
    this.name = 'HeldReplyRollback';
  }
}
