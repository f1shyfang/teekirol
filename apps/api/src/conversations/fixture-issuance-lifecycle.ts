/**
 * The fixture-only durable issuance lifecycle of one admitted Conversations turn.
 *
 * The preparation stage commits one immutable intent per `(C, M)` and stops. This pass carries that
 * intent — and only that intent — forward through the approved `prepared → contacting → active`
 * lifecycle, and then publishes the one challenge prompt. It is the ordinary maintenance cadence that
 * drives it, exactly as it drives the work processor, and one pass runs at a time in a process; across
 * processes the existing per-conversation advisory lock is the exclusion.
 *
 * The order is the approved one and it is structural:
 *
 *  1. A bounded, non-locking due scan in a transaction of its own, released before any lock is asked
 *     for. Nothing in it decides anything.
 *  2. `withChatSession(company, persisted private address)`, outside every row transaction.
 *  3. One short transaction that re-resolves the exact owner, principal, kid, receipt and turn, the
 *     case and its origin, the trusted contact/actor/resource binding and the challenge limits in
 *     force, and then claims the stage by compare-and-set: `prepared → contacting` (the one issue
 *     claim) or `contacting → contacting` (a fenced lookup claim). A challenge whose deadline has
 *     passed, or whose tightened policy deadline has passed, is settled terminally in this same
 *     transaction on the structurally bound admitted tuple alone — no grant is asked for, and none is
 *     granted — with a bounded audit, the exact held link cleared and the exact occupied turn released.
 *  4. The connector call, outside every row transaction: `issue` only for the claim just made, and
 *     `lookup` only for a claim of an already contacting intent, which is only taken after the current
 *     target and limits have been re-read. No path issues twice, and an unknown lookup result leaves
 *     the intent contacting under its original key.
 *  5. One activation transaction: the acceptance is matched against the exact company, verification
 *     and issue key the provider's own record carries, its immutable deadline and this intent's claim
 *     window, and an instant after the decision is never accepted. Then the intent is activated, the
 *     pending `VerificationRecord` is written with the immutable verification id and the capped
 *     bounds, the case's summary that names this challenge is updated, and the actual protected handle
 *     and the exact held link are stored.
 *  6. One separate scoped transaction that publishes the fixed neutral prompt through Guardrails with
 *     a deterministic message id and the exact in-reply-to, and takes the durable prompt marker only
 *     for the prompt the guard itself approved.
 *
 * What this pass never does: mark a verification verified, create a grant, touch a proof reservation,
 * write a code, a contact, a handle, an alias or a booking assertion into a prompt, transport anything
 * externally, publish the platform's fallback copy in the prompt's place, or fall back to raw text when
 * the guard cannot decide.
 */
import { randomUUID } from 'node:crypto';

import type {
  ConciergeStore,
  ConciergeTransactionScope,
  IssuanceCandidate,
  IssuanceIntent,
  IssuanceIntentState,
  IntakeConversation,
  IntakeKid,
  IntakePrincipal,
  IntakeReceipt,
} from '@teekirol/db';
import { challengeExpiry, type GuardScope } from '@teekirol/guardrails';
import { CONTRACT_VERSION, type OutboundMessage } from '@teekirol/shared-types';
import { deterministicUuid } from '@teekirol/integrations';

import { storedProducer, type TranscriptReplyPublication } from '../guardrails/transcript-writer.js';
import { FIRST_CASE_WORKFLOW } from './case-bind-service.js';
import type { FixtureIssuanceConnector, FixtureIssueResult, FixtureIssuanceLookup } from './fixture-issuance.js';
import type { ConversationIssuanceService, IssuanceRefusal } from './issuance-service.js';
import { lockedConversationRefusal, lockedGrantRefusal } from './locked-access.js';
import { utcIso } from './outcomes.js';
import type { ConversationSessionLock } from './ports.js';
import { isLiveReceipt } from './work-processor.js';

/** The one channel this fixture composition serves, and the channel a handle belongs to. */
const CHANNEL = 'web_chat' as const;

/** The scope the send grant is judged on, as the intake judges it. */
const SEND_SCOPE = 'conversations_send' as const;
/** The read authorization a live case projection needs before a prompt may be published. */
const READ_SCOPE = 'conversations_read' as const;

/**
 * The one fixed, neutral prompt this phase publishes.
 *
 * It is a code constant: no code, contact, handle, alias, case summary, booking fact or model text can
 * enter it. It is the same sentence for every challenge, and it deliberately does not ask the customer
 * to type anything into this conversation: the proof path is the verification step, not a reply here,
 * so the prompt points at that step and never invites a code to be sent as a chat message.
 */
export const VERIFICATION_PROMPT_TEXT = 'Use the verification step to continue.';

/** The stable prompt id of one challenge: the same intent always yields the same message id. */
export function verificationPromptMessageId(intentId: string): string {
  return deterministicUuid(`teekirol.conversations.verification-prompt:${intentId}`);
}

/** One bounded page of due work, and how many passes one drain may take. */
const DEFAULT_SCAN_LIMIT = 16;
const MAX_SCAN_LIMIT = 64;
const DEFAULT_DRAIN_PASSES = 2;
const MAX_DRAIN_PASSES = 4;

/** Why a candidate wrote nothing: the rows it read are no longer the rows it locked. */
export type IssuanceLifecyclePause =
  | 'binding_changed'
  | 'credential_not_found'
  | 'grant_not_live'
  | 'conversation_not_live'
  | 'receipt_not_live'
  | 'issuance_intent_absent'
  /** The stored intent was prepared for another connector than the one this pass calls. */
  | 'connector_mismatch'
  /**
   * The active challenge has no persisted verification of its own: no pending record, or one that
   * names another company, case or challenge. Its window is therefore unproven, and no prompt is
   * published until the row it should have is the row it has.
   */
  | 'verification_missing'
  /**
   * A bound has passed while the proof path still has work of its own: a counted slot the provider may
   * still authoritatively answer, or an outstanding completion the app still has to write. Retiring the
   * challenge underneath that work would settle a slot the app may still answer, so this pass defers.
   * At the immutable deadline the deferral is bounded by that slot's own typed settlement; before it,
   * by the immutable deadline itself. Nothing is granted while it stands.
   */
  | 'proof_outstanding'
  | IssuanceRefusal;

/** What one candidate settled. */
export type IssuanceLifecycleOutcome =
  /**
   * The challenge is active, after this pass or already before it. `activated` says whether *this*
   * pass committed the activation, and `prompted` whether it published the prompt, so a repeated
   * pass over an already-active challenge is never counted as new work.
   */
  | {
      readonly kind: 'active';
      readonly conversationId: string;
      readonly caseId: string;
      readonly activated: boolean;
      readonly prompted: boolean;
    }
  /** An earlier claim's outcome is still unknown: the intent stays contacting and issues nothing. */
  | { readonly kind: 'awaiting_acceptance'; readonly conversationId: string }
  /** The issuance ended terminally: the turn is withheld and its exact slot released. */
  | { readonly kind: 'withheld'; readonly conversationId: string }
  | { readonly kind: 'paused'; readonly conversationId: string; readonly reason: IssuanceLifecyclePause }
  /** A genuine race or an unavailable seam: a later pass reads the queue again. */
  | { readonly kind: 'retry'; readonly conversationId: string; readonly reason: 'serialization_conflict' | 'publication_unavailable' };

/**
 * The bounded result of one lifecycle pass.
 *
 * Every counter names a transition this pass committed, and nothing else: `activated` counts the
 * intents that moved `contacting → active` here, `prompted` the prompts published here, and a pass
 * that found work already done counts it nowhere. The provider's own call and effect counts are never
 * derived from this summary — the fixture ledger read on its own connection is the only claim about
 * them.
 */
export interface IssuanceLifecycleSummary {
  readonly scanned: number;
  readonly activated: number;
  readonly prompted: number;
  readonly awaitingAcceptance: number;
  readonly withheld: number;
  readonly paused: number;
  readonly retried: number;
}

/** The publication seam: the composition's own guarded transcript publication. */
export interface IssuancePromptPublication {
  publishWithOrigin(scope: GuardScope, message: OutboundMessage): Promise<TranscriptReplyPublication>;
}

export interface ConversationIssuanceLifecycleOptions {
  /** The composition's store: the due scan and every short lifecycle transaction. */
  readonly store: ConciergeStore;
  /** The real preparation stage, for its case/target and policy judgements. */
  readonly issuance: ConversationIssuanceService;
  /** The fixture-only provider port: one issue and one read-only lookup, nothing else. */
  readonly connector: FixtureIssuanceConnector;
  /** The composition's guarded transcript publication. */
  readonly publication: IssuancePromptPublication;
  /** The conversation's existing session lock, taken outside every row transaction. */
  readonly withChatSession: ConversationSessionLock;
  /** The configured company this pass serves. */
  readonly companyId: string;
  /** The configured endpoint part of every candidate's principal. */
  readonly endpoint: string;
  /** At most this many candidates per scan, 1–64. */
  readonly scanLimit?: number;
  /** At most this many passes per drain, 1–4; a pass stops early when nothing moved. */
  readonly drainPasses?: number;
  /** The injected server clock: no instant is read from a candidate. */
  readonly now?: () => Date;
  /**
   * The internal issue-step seam.
   *
   * It is called exactly once, after the provider ledger committed its acceptance and before the
   * activation transaction opens, so a trusted acceptance run can simulate one process interruption at
   * the only instant that matters: after the real acceptance exists and before anything activated it.
   * The composition never supplies it, no environment variable selects it, and it can neither fail the
   * call nor change the provider's answer — it only lets a caller stop this process there.
   */
  readonly afterAcceptanceCommitted?: (intent: IssuanceIntent) => Promise<void>;
}

/** What the claim transaction decided the pass must do next. */
type ClaimDecision =
  | { readonly kind: 'issue'; readonly intent: IssuanceIntent }
  | { readonly kind: 'lookup'; readonly intent: IssuanceIntent }
  | { readonly kind: 'prompt'; readonly intent: IssuanceIntent }
  /** An active challenge whose one prompt is already published: nothing is left to do here. */
  | { readonly kind: 'done'; readonly intent: IssuanceIntent }
  | { readonly kind: 'withheld' }
  | { readonly kind: 'paused'; readonly reason: IssuanceLifecyclePause }
  | { readonly kind: 'retry'; readonly reason: 'serialization_conflict' };

export class ConversationIssuanceLifecycle {
  private readonly store: ConciergeStore;
  private readonly issuance: ConversationIssuanceService;
  private readonly connector: FixtureIssuanceConnector;
  private readonly publication: IssuancePromptPublication;
  private readonly sessionLock: ConversationSessionLock;
  private readonly companyId: string;
  private readonly endpoint: string;
  private readonly scanLimit: number;
  private readonly drainPasses: number;
  private readonly now: () => Date;
  private readonly afterAcceptanceCommitted: ((intent: IssuanceIntent) => Promise<void>) | null;
  /** The pass running in this process, so two ticks of one process never overlap. */
  private inFlight: Promise<IssuanceLifecycleSummary> | null = null;
  /** Set by `stop`: no pass starts after it, and the one in flight is awaited. */
  private stopped = false;

  constructor(options: ConversationIssuanceLifecycleOptions) {
    if (typeof options.companyId !== 'string' || options.companyId.length === 0) {
      throw new TypeError('the issuance lifecycle needs the company it serves');
    }
    if (typeof options.endpoint !== 'string' || options.endpoint.length === 0) {
      throw new TypeError('the issuance lifecycle needs the endpoint it serves');
    }
    this.store = options.store;
    this.issuance = options.issuance;
    this.connector = options.connector;
    this.publication = options.publication;
    this.sessionLock = options.withChatSession;
    this.companyId = options.companyId;
    this.endpoint = options.endpoint;
    this.scanLimit = bounded(options.scanLimit, DEFAULT_SCAN_LIMIT, 1, MAX_SCAN_LIMIT, 'scan limit');
    this.drainPasses = bounded(options.drainPasses, DEFAULT_DRAIN_PASSES, 1, MAX_DRAIN_PASSES, 'drain passes');
    this.now = options.now ?? (() => new Date());
    this.afterAcceptanceCommitted = options.afterAcceptanceCommitted ?? null;
  }

  /**
   * One bounded lifecycle pass: the maintenance cadence's tick and a direct caller's own.
   *
   * A tick that arrives while this process is already draining shares that pass instead of starting a
   * second one, and a tick after `stop` is fenced and answers `null`. Cross-process exclusion is the
   * existing session lock each candidate is drained under.
   */
  async tick(): Promise<IssuanceLifecycleSummary | null> {
    if (this.stopped) return null;
    if (this.inFlight !== null) return this.inFlight;
    const pass = this.drain().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = pass;
    return pass;
  }

  /** Fence every later pass and await the one in flight, before any pool is closed. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined);
  }

  /** Scan once, release the scan, then drain each due candidate under its own session lock. */
  private async drain(): Promise<IssuanceLifecycleSummary> {
    const outcomes: IssuanceLifecycleOutcome[] = [];
    const settled = new Set<string>();
    let scanned = 0;

    for (let pass = 0; pass < this.drainPasses; pass += 1) {
      const candidates = await this.store.transaction(this.companyId, (tx) =>
        tx.issuance.readCandidates({ companyId: this.companyId, limit: this.scanLimit }),
      );
      scanned += candidates.length;
      if (candidates.length === 0) break;

      let moved = false;
      for (const candidate of candidates) {
        if (settled.has(candidate.intentId)) continue;
        const outcome = await this.process(candidate);
        if (outcome.kind !== 'retry') settled.add(candidate.intentId);
        outcomes.push(outcome);
        // Only a committed transition or a genuine retry earns another scan: finding work already done
        // is not movement, and counting it as such would spend a second pass on the same rows.
        if (
          outcome.kind === 'retry' ||
          outcome.kind === 'withheld' ||
          (outcome.kind === 'active' && (outcome.activated || outcome.prompted))
        ) {
          moved = true;
        }
      }
      if (!moved) break;
    }

    return {
      scanned,
      activated: outcomes.filter((outcome) => outcome.kind === 'active' && outcome.activated).length,
      prompted: outcomes.filter((outcome) => outcome.kind === 'active' && outcome.prompted).length,
      awaitingAcceptance: outcomes.filter((outcome) => outcome.kind === 'awaiting_acceptance').length,
      withheld: outcomes.filter((outcome) => outcome.kind === 'withheld').length,
      paused: outcomes.filter((outcome) => outcome.kind === 'paused').length,
      retried: outcomes.filter((outcome) => outcome.kind === 'retry').length,
    };
  }

  /** One candidate, under the conversation's own advisory lock and distinct short transactions. */
  private async process(candidate: IssuanceCandidate): Promise<IssuanceLifecycleOutcome> {
    try {
      return await this.sessionLock(candidate.companyId, candidate.address, () => this.drainIntent(candidate));
    } catch (error) {
      return this.settled(candidate, error);
    }
  }

  /** The claim, the provider call outside any transaction, then activation and publication. */
  private async drainIntent(candidate: IssuanceCandidate): Promise<IssuanceLifecycleOutcome> {
    const decision = await this.store.transaction(candidate.companyId, (tx) => this.claimPass(tx, candidate));
    if (decision.kind === 'withheld') return { kind: 'withheld', conversationId: candidate.conversationId };
    if (decision.kind === 'paused') {
      return { kind: 'paused', conversationId: candidate.conversationId, reason: decision.reason };
    }
    if (decision.kind === 'retry') {
      return { kind: 'retry', conversationId: candidate.conversationId, reason: decision.reason };
    }
    if (decision.kind === 'done') {
      return {
        kind: 'active',
        conversationId: candidate.conversationId,
        caseId: decision.intent.caseId,
        activated: false,
        prompted: false,
      };
    }
    if (decision.kind === 'prompt') return this.publishPrompt(candidate, decision.intent, false);

    // The connector runs outside every row transaction, under the session lock that fences this
    // conversation: no provider call is ever made while a row lock is held.
    if (decision.kind === 'issue') {
      const result = await this.connector.issue({
        companyId: decision.intent.companyId,
        verificationId: decision.intent.verificationId,
        issueKey: decision.intent.issueKey,
        expiresAt: decision.intent.expiresAt,
      });
      // The acceptance is durable in the provider's own ledger from this instant on. The trusted
      // acceptance seam may stop this process here and nowhere else: an acceptance is the only answer
      // that has a durable provider effect to interrupt after.
      if (this.afterAcceptanceCommitted !== null && result.kind === 'accepted') {
        await this.afterAcceptanceCommitted(decision.intent);
      }
      return this.settleObservation(candidate, decision.intent, result);
    }

    const lookup: FixtureIssuanceLookup = await this.connector.lookup({
      companyId: decision.intent.companyId,
      verificationId: decision.intent.verificationId,
      issueKey: decision.intent.issueKey,
    });
    if (lookup.kind === 'unknown') {
      // Unknown is not a nonacceptance: the intent stays contacting and nothing is issued again.
      return { kind: 'awaiting_acceptance', conversationId: candidate.conversationId };
    }
    // A read is not a delivery: the recovered acceptance is handled exactly like an issue's answer,
    // including the scope check that proves it is this intent's own.
    return this.settleObservation(candidate, decision.intent, lookup);
  }

  /** A typed provider answer, applied in the activation transaction or as a terminal outcome. */
  private async settleObservation(
    candidate: IssuanceCandidate,
    claimed: IssuanceIntent,
    observation: FixtureIssueResult | FixtureIssuanceLookup,
  ): Promise<IssuanceLifecycleOutcome> {
    const settled = await this.store.transaction(candidate.companyId, (tx) =>
      this.activationPass(tx, candidate, claimed, observation),
    );
    switch (settled.kind) {
      case 'activated':
        return this.publishPrompt(candidate, settled.intent, true);
      case 'withheld':
        return { kind: 'withheld', conversationId: candidate.conversationId };
      case 'awaiting_acceptance':
        return { kind: 'awaiting_acceptance', conversationId: candidate.conversationId };
      case 'paused':
        return { kind: 'paused', conversationId: candidate.conversationId, reason: settled.reason };
      case 'retry':
        return { kind: 'retry', conversationId: candidate.conversationId, reason: settled.reason };
    }
  }

  /**
   * The one short claim transaction: re-resolve everything, then claim exactly one stage.
   *
   * The binding is re-read in the module's fixed order — principal and kid, the conversation, the
   * receipt and the turn — and the same locked rows decide the retention, the receipt and the exact
   * occupied turn. The intent is then locked together with its case and origin, and only the stage it
   * is in is allowed to move.
   *
   * Three rules order the rest. A challenge at or past its deadline, or past any tighter bound the
   * revision now in force or the challenge's own persisted pending record implies, is settled
   * terminally here on the structurally bound admitted tuple alone: a grant that has just expired is no
   * reason to keep an unanswerable challenge alive, and retiring it grants no authority. The immutable
   * deadline is judged before the revision is even read, so it retires a challenge that reached it even
   * when no revision is available at all. An unresolved `contacting` intent is only looked up after its
   * current target and the current Guardrails limits have been re-read, so a lookup never recovers an
   * acceptance into a target that no longer describes it. And the claim itself is decided at an
   * instant sampled *after* those reads, because a directory or policy read can be slow and a deadline
   * judged against the earlier instant may already have passed.
   */
  private async claimPass(
    tx: ConciergeTransactionScope,
    candidate: IssuanceCandidate,
  ): Promise<ClaimDecision> {
    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked;

    const issuance = await tx.issuance.lockClaim({
      companyId: candidate.companyId,
      intentId: candidate.intentId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
    });
    if (issuance.kind !== 'locked') return { kind: 'paused', reason: 'issuance_intent_absent' };
    const intent = issuance.intent;
    if (intent.state !== candidate.state) {
      // The stage moved under the scan: a later pass reads the queue as it now stands.
      return { kind: 'retry', reason: 'serialization_conflict' };
    }

    // The immutable deadline is judged first, on the structurally bound admitted tuple alone: an intent
    // at or past the deadline it was prepared with ends even when no guard revision can be read at all.
    // Nothing below this point is reached on that path — no revision, no grant, no provider call.
    const immutableAt = this.now();
    if (immutableAt.getTime() >= intent.expiresAt.getTime()) {
      return this.withhold(tx, intent, 'expired', immutableAt);
    }

    // The revision in force, read under the same per-company lock a publication takes, so a tightening
    // committed concurrently cannot be overtaken by this pass.
    const current = await this.issuance.currentPolicyInTransaction(tx, intent.companyId);
    if (current.kind === 'unavailable') return { kind: 'paused', reason: 'settings_unavailable' };

    // The window the challenge was actually published under, for the active stage: the persisted
    // pending record's own deadline caps every judgement below, so a later loosening of the revision
    // cannot revive a challenge that was retired, or extend one that was written shorter.
    const verification = await this.persistedVerification(tx, intent);
    const pendingExpiry = verification.kind === 'pending' ? verification.expiresAt : null;

    // The first terminal judgement, before any ordinary claim and without asking for authority.
    const decided = await this.terminalDecision(tx, intent, current.policy, this.now(), pendingExpiry);
    if (decided !== null) return decided;
    // Active work whose one prompt is already published has nothing left to claim.
    if (intent.state === 'active' && intent.promptedAt !== null) return { kind: 'done', intent };

    const revalidated = await this.issuance.revalidateInTransaction(tx, intent);

    // The instant the claim below is decided at: sampled after the policy read and the target read it
    // depends on, and re-judged, so a slow read can only make this pass stricter.
    const at = this.now();
    const late = await this.terminalDecision(tx, intent, current.policy, at, pendingExpiry);
    if (late !== null) return late;

    if (revalidated.kind === 'refused') {
      // A contacting intent whose target is definitively gone is settled terminally here: an
      // acceptance recovered under it could never be activated, and leaving it contacting would keep
      // asking the provider about a target nothing describes any more. A prepared intent and a live
      // challenge keep their row and pause instead, because nothing is withheld yet.
      if (intent.state === 'contacting') return this.withhold(tx, intent, 'unavailable', at);
      return { kind: 'paused', reason: revalidated.reason };
    }

    // Every ordinary claim below needs the approved active send authority, at that same instant.
    if (lockedGrantRefusal(locked.principal, locked.kid, SEND_SCOPE, at) !== null) {
      return { kind: 'paused', reason: 'grant_not_live' };
    }

    if (intent.state === 'prepared') {
      // The intent names the connector it was prepared for, and this pass may only call that one.
      if (intent.connectorId !== this.connector.connectorId) {
        return { kind: 'paused', reason: 'connector_mismatch' };
      }
      const claimed = await tx.issuance.beginContacting({
        companyId: intent.companyId,
        intentId: intent.intentId,
        expectedGeneration: intent.generation,
        at,
      });
      return claimed.kind === 'advanced'
        ? { kind: 'issue', intent: claimed.intent }
        : { kind: 'retry', reason: 'serialization_conflict' };
    }

    if (intent.state === 'contacting') {
      // A prior claim may already have issued under this exact key. This pass only looks it up, under
      // its own fenced generation, so two reconcilers cannot both recover the same acceptance.
      const claimed = await tx.issuance.claimLookup({
        companyId: intent.companyId,
        intentId: intent.intentId,
        expectedGeneration: intent.generation,
        at,
      });
      return claimed.kind === 'advanced'
        ? { kind: 'lookup', intent: claimed.intent }
        : { kind: 'retry', reason: 'serialization_conflict' };
    }

    // Active, with its prompt still unpublished: the publication pass owns that decision.
    return { kind: 'prompt', intent };
  }

  /**
   * Whether this intent has to end terminally at this instant, decided without any grant.
   *
   * The deadline is the intent's own immutable one, or the tighter one the revision now in force
   * implies, or the still tighter one the challenge's own persisted pending record carries:
   * `verificationExpiry` is that record's deadline, and it can only ever shorten the window it was
   * written with. `expired` is settled only at or after the immutable deadline; anything earlier is a
   * definitive withdrawal under the bounds in force, which is why it is never reported as an expiry.
   *
   * Both branches defer to the proof path while it still owns work of this challenge. At the immutable
   * deadline that is a counted slot the provider may still answer: its typed settlement, not the shared
   * verification settle this withdrawal calls, is what spends it. Before it, that is either such a slot
   * or a completion the app still owes, and the immutable deadline above bounds the deferral.
   */
  private async terminalDecision(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
    policy: Parameters<typeof challengeExpiry>[1],
    at: Date,
    verificationExpiry: Date | null,
  ): Promise<ClaimDecision | null> {
    if (at.getTime() >= intent.expiresAt.getTime()) {
      // The immutable deadline is the instant at which an unresolved counted slot ends — but it ends
      // through the typed proof path, which spends it with its own verdict and its own withholding.
      // The shared verification settle this withdrawal calls reconciles a waiting reservation as
      // `unknown`, so running it first would clear the app's own recorded attempt and leave the exact
      // retry nothing to settle. Nothing here may do that: the challenge stays owned by the proof path,
      // its deadline has passed, nothing is granted, and the next pass retires it as expired the moment
      // that slot has its typed outcome. This is the bounded limit of that ownership: a slot nobody
      // ever retries keeps the intent active past its deadline rather than being settled generically.
      if (
        intent.state === 'active' &&
        (await tx.proof.hasPendingAttempt({
          companyId: intent.companyId,
          conversationId: intent.conversationId,
          clientMessageId: intent.clientMessageId,
        }))
      ) {
        return { kind: 'paused', reason: 'proof_outstanding' };
      }
      return this.withhold(tx, intent, 'expired', at);
    }
    if (at.getTime() >= boundedChallengeExpiry(intent, policy, verificationExpiry).getTime()) {
      // A tighter bound than the immutable one has passed. An active challenge whose proof path
      // still has work of its own is not withdrawn underneath it: a counted slot the provider may
      // still answer and a completion the app still owes are both settled through the proof path,
      // which the immutable-deadline branch above defers to on the same terms.
      if (
        intent.state === 'active' &&
        (await tx.proof.hasOutstandingWork({
          companyId: intent.companyId,
          conversationId: intent.conversationId,
          clientMessageId: intent.clientMessageId,
        }))
      ) {
        return { kind: 'paused', reason: 'proof_outstanding' };
      }
      return this.withhold(tx, intent, 'unavailable', at);
    }
    return null;
  }

  /**
   * The exact persisted verification of one active challenge, and the window it carries.
   *
   * The row has to be this tenant's, this case's and this challenge's, and it is the only record of
   * the deadline the challenge was actually activated under. `pending` is the one status a prompt is
   * ever published behind; a row that already ended is reported as `terminal` so it can be retired
   * without that record ever being written, and a row that is absent or names another company, case or
   * challenge is reported as `absent` rather than repaired or re-created.
   */
  private async persistedVerification(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
  ): Promise<
    | { readonly kind: 'pending'; readonly expiresAt: Date }
    | { readonly kind: 'terminal'; readonly expiresAt: Date }
    | { readonly kind: 'absent' }
  > {
    if (intent.state !== 'active') return { kind: 'absent' };
    const record = await tx.verifications.findById(intent.companyId, intent.verificationId);
    const expiresAt = record === null ? null : new Date(record.expiresAt);
    if (
      record === null ||
      expiresAt === null ||
      !Number.isFinite(expiresAt.getTime()) ||
      record.companyId !== intent.companyId ||
      record.verificationId !== intent.verificationId ||
      record.caseId !== intent.caseId
    ) {
      return { kind: 'absent' };
    }
    return record.status === 'pending'
      ? { kind: 'pending', expiresAt }
      : { kind: 'terminal', expiresAt };
  }

  /**
   * End one intent terminally, in this transaction, with its bounded audit and the exact release.
   *
   * The terminal move is a compare-and-set on the stage and generation just read, so a challenge that
   * moved cannot be retired by this pass. An active challenge's own pending verification record is
   * retired with it, under the status its outcome names and the bounded instant of this decision; a
   * record that already succeeded is read but never written, so a completed success is preserved
   * exactly as it stands. The case summary follows only through that record's own guarded write, which
   * matches the challenge id. The audit is content-free, the held link is cleared only for an active
   * challenge that actually held one, and the occupied turn is released only for this exact message.
   *
   * Active work is judged first and fails closed: while a counted slot of this exact message is still
   * waiting, this method writes nothing and pauses with `proof_outstanding`, so the caller-free
   * deadline pass keeps sole ownership of that slot's typed settlement no matter which branch called
   * here.
   */
  private async withhold(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
    state: 'expired' | 'unavailable',
    at: Date,
  ): Promise<ClaimDecision> {
    // Fail closed for active work, whichever branch reached this method: while the proof path still
    // holds a counted slot of this exact message, the shared verification settle below would reconcile
    // that slot as `unknown` and take its typed outcome away from the caller-free deadline pass, which
    // is its only owner. The direct withhold branches — the immutable deadline in the claim pass and
    // the two deferred judgements — therefore pause here exactly as the deadline decision does, rather
    // than settling an unknown slot with no typed verdict.
    if (
      intent.state === 'active' &&
      (await tx.proof.hasPendingAttempt({
        companyId: intent.companyId,
        conversationId: intent.conversationId,
        clientMessageId: intent.clientMessageId,
      }))
    ) {
      return { kind: 'paused', reason: 'proof_outstanding' };
    }

    const live: Extract<IssuanceIntentState, 'prepared' | 'contacting' | 'active'> =
      intent.state === 'active' ? 'active' : intent.state === 'contacting' ? 'contacting' : 'prepared';
    const record =
      live === 'active' ? await tx.verifications.findById(intent.companyId, intent.verificationId) : null;

    const ended = await tx.issuance.terminate({
      companyId: intent.companyId,
      intentId: intent.intentId,
      expectedGeneration: intent.generation,
      expectedState: live,
      state,
      at,
    });
    if (ended.kind !== 'advanced') return { kind: 'retry', reason: 'serialization_conflict' };

    await tx.audit.append({
      contractVersion: CONTRACT_VERSION,
      eventId: randomUUID(),
      companyId: intent.companyId,
      caseId: intent.caseId,
      occurredAt: utcIso(at),
      kind: 'verification_withheld',
      details: { terminal: state },
    });

    if (live === 'active') {
      // Only a still-pending record is retired here, and it is retired under its own compare-and-set:
      // a challenge that already completed keeps its success, and a record this pass cannot retire
      // rolls the whole withdrawal back rather than leaving a live challenge behind a dead intent.
      if (record !== null && record.status === 'pending') {
        await tx.verifications.settle({
          companyId: intent.companyId,
          verificationId: intent.verificationId,
          expectedStatus: 'pending',
          status: state === 'expired' ? 'expired' : 'abandoned',
          ...(state === 'expired' ? { failureReason: 'expired' as const } : {}),
          completedAt: utcIso(at),
        });
      }
      const cleared = await tx.issuance.clearHeld({
        companyId: intent.companyId,
        conversationId: intent.conversationId,
        clientMessageId: intent.clientMessageId,
        caseId: intent.caseId,
        verificationId: intent.verificationId,
      });
      if (!cleared) throw new LifecycleRollback({ kind: 'retry', reason: 'serialization_conflict' });
    }

    const released = await tx.issuance.releaseTurn({
      companyId: intent.companyId,
      conversationId: intent.conversationId,
      clientMessageId: intent.clientMessageId,
    });
    if (!released) throw new LifecycleRollback({ kind: 'retry', reason: 'serialization_conflict' });
    return { kind: 'withheld' };
  }

  /**
   * The activation transaction: the acceptance is matched, then everything it activates commits.
   *
   * The acceptance has to name the exact stored scope and issue key, carry the immutable deadline, and
   * have been realized inside this intent's own claim window. Only then is the intent activated, its
   * pending verification recorded with the immutable id and the capped bounds, the case summary
   * updated, the actual handle stored and this exact admitted inbound held. Nothing here marks a
   * verification verified, creates a grant or reserves a proof slot.
   */
  private async activationPass(
    tx: ConciergeTransactionScope,
    candidate: IssuanceCandidate,
    claimed: IssuanceIntent,
    observation: FixtureIssueResult | FixtureIssuanceLookup,
  ): Promise<
    | { readonly kind: 'activated'; readonly intent: IssuanceIntent }
    | { readonly kind: 'withheld' }
    | { readonly kind: 'awaiting_acceptance' }
    | { readonly kind: 'paused'; readonly reason: IssuanceLifecyclePause }
    | { readonly kind: 'retry'; readonly reason: 'serialization_conflict' }
  > {
    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked;

    const issuance = await tx.issuance.lockClaim({
      companyId: candidate.companyId,
      intentId: candidate.intentId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
    });
    if (issuance.kind !== 'locked') return { kind: 'paused', reason: 'issuance_intent_absent' };
    const intent = issuance.intent;

    // The row this pass claimed is the row it may activate: a stage or generation that moved belongs to
    // another pass, which owns the decision.
    if (intent.state !== 'contacting' || intent.generation !== claimed.generation) {
      return { kind: 'retry', reason: 'serialization_conflict' };
    }

    // The revision in force is read before the deadline is judged, and the instant that judgement and
    // the activation are decided at is sampled after it: a tightened revision and a slow read both have
    // to be part of the answer.
    const current = await this.issuance.currentPolicyInTransaction(tx, intent.companyId);
    if (current.kind === 'unavailable') return { kind: 'paused', reason: 'settings_unavailable' };

    const revalidated = await this.issuance.revalidateInTransaction(tx, intent);

    const at = this.now();
    if (at.getTime() >= intent.expiresAt.getTime()) {
      const withheld = await this.withhold(tx, intent, 'expired', at);
      return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
    }
    // A tightened policy deadline before the immutable one settles the challenge as unavailable: it
    // cannot be made answerable under the revision now in force.
    const effectiveExpiry = earliestDate(policyDeadline(intent, current.policy), intent.expiresAt);
    if (at.getTime() >= effectiveExpiry.getTime()) {
      const withheld = await this.withhold(tx, intent, 'unavailable', at);
      return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
    }

    if (revalidated.kind === 'refused') {
      const withheld = await this.withhold(tx, intent, 'unavailable', at);
      return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
    }

    if (observation.kind === 'unknown') return { kind: 'awaiting_acceptance' };
    if (observation.kind === 'refused') {
      // A definitive nonacceptance retires the intent: nothing may activate it later.
      const withheld = await this.withhold(tx, intent, 'unavailable', at);
      return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
    }

    // The one accepted observation: the provider's own record has to name this exact company, this
    // exact verification and this exact issue key, carry the immutable deadline, and have been
    // realized after the claim, *before* the deadline and not after the instant this decision is taken.
    // Anything else is not this intent's acceptance, and an acceptance from the future is not one at
    // all: it cannot activate a challenge that was decided before it existed.
    if (
      observation.companyId !== intent.companyId ||
      observation.verificationId !== intent.verificationId ||
      observation.issueKey !== intent.issueKey ||
      observation.expiresAt.getTime() !== intent.expiresAt.getTime() ||
      observation.acceptedAt.getTime() < (intent.contactingAt?.getTime() ?? 0) ||
      observation.acceptedAt.getTime() >= intent.expiresAt.getTime() ||
      observation.acceptedAt.getTime() > at.getTime()
    ) {
      return { kind: 'awaiting_acceptance' };
    }

    const activated = await tx.issuance.activate({
      companyId: intent.companyId,
      intentId: intent.intentId,
      expectedGeneration: intent.generation,
      issueKey: intent.issueKey,
      channel: CHANNEL,
      protectedHandle: observation.handle,
      at,
    });
    if (activated.kind !== 'advanced') return { kind: 'retry', reason: 'serialization_conflict' };

    // The real pending verification record: the immutable identity the intent already bound, the
    // capped attempt limit the revision implies, and the earlier of the immutable and current deadlines.
    const attempts = Math.min(intent.attemptLimit, current.policy.attempts);
    await tx.verifications.record({
      contractVersion: CONTRACT_VERSION,
      verificationId: intent.verificationId,
      companyId: intent.companyId,
      caseId: intent.caseId,
      subjectActorId: intent.subjectActorId,
      workflow: FIRST_CASE_WORKFLOW,
      scope: {
        resourceType: intent.resourceType,
        resourceId: intent.resourceId,
        actions: [intent.action],
      },
      level: 'challenge',
      status: 'pending',
      attempts: { used: 0, limit: attempts },
      startedAt: utcIso(observation.acceptedAt),
      expiresAt: utcIso(effectiveExpiry),
      secretsRecorded: false,
    });

    const summarized = await tx.issuance.syncCaseVerification({
      companyId: intent.companyId,
      caseId: intent.caseId,
      verificationId: intent.verificationId,
      // The predecessor this pass locked: the summary the case carried when the document was opened,
      // whose challenge never had a record. Handing it over is the ordinary case — the summary has to
      // name this challenge once it is active — while a case that already names a real challenge is
      // left exactly as it stands and rolls this activation back instead.
      expectedPriorVerificationId: issuance.case?.serviceCase.verification.verificationId ?? null,
      expiresAt: effectiveExpiry,
      at,
    });
    if (!summarized) throw new LifecycleRollback({ kind: 'retry', reason: 'serialization_conflict' });

    const held = await tx.issuance.holdExact({
      companyId: intent.companyId,
      conversationId: intent.conversationId,
      clientMessageId: intent.clientMessageId,
      caseId: intent.caseId,
      verificationId: intent.verificationId,
    });
    if (!held) throw new LifecycleRollback({ kind: 'retry', reason: 'serialization_conflict' });

    return { kind: 'activated', intent: activated.intent };
  }

  /**
   * The one publication transaction, after activation committed.
   *
   * It re-locks the binding and the intent, rechecks the target, the revision in force, the
   * challenge's own persisted pending verification, the live read authorization, the case, the stage
   * and the window, decides the fixed prompt through the composition's own Guardrails publication,
   * stores exactly that row with the correct producer and takes the durable single marker in the same
   * commit.
   *
   * The window here is not the revision's alone: the persisted pending record is required, and its own
   * deadline caps the window on top of the immutable and current ones, so a loosened revision cannot
   * revive a challenge that was retired or published shorter. An active record that already ended can
   * therefore never get a newly published prompt: it is retired under the bounded policy, which leaves
   * that record — a success included — exactly as it stands, and an absent one pauses instead.
   *
   * Three distinctions are deliberate. Only a genuinely Guardrails-approved *prompt* takes the marker:
   * a platform fallback is not this prompt, so it is never published in its place, and a refusal that
   * leaves both copies refused is the same guarded withholding. A guard that could not decide at all is
   * not a refusal: the transaction rolls back, nothing is written, and the challenge stays recoverable
   * while it is live. And if the marker's compare-and-set fails after the row was stored, the whole
   * transaction rolls back rather than committing an outbound row no marker accounts for.
   */
  private async publishPrompt(
    candidate: IssuanceCandidate,
    claimed: IssuanceIntent,
    activated: boolean,
  ): Promise<IssuanceLifecycleOutcome> {
    type Published =
      | { readonly kind: 'published' }
      | { readonly kind: 'withheld' }
      | { readonly kind: 'paused'; readonly reason: IssuanceLifecyclePause }
      | { readonly kind: 'retry'; readonly reason: 'serialization_conflict' };

    const result: Published = await this.store.transaction(candidate.companyId, async (tx): Promise<Published> => {
      const locked = await this.lockedBinding(tx, candidate);
      if (locked.kind !== 'locked') return locked;

      const issuance = await tx.issuance.lockClaim({
        companyId: candidate.companyId,
        intentId: candidate.intentId,
        conversationId: candidate.conversationId,
        clientMessageId: candidate.clientMessageId,
      });
      if (issuance.kind !== 'locked') return { kind: 'paused', reason: 'issuance_intent_absent' };
      const intent = issuance.intent;
      if (intent.state !== 'active' || intent.promptedAt !== null) {
        return { kind: 'retry', reason: 'serialization_conflict' };
      }

      // The challenge's own persisted verification: the row this prompt would be published behind.
      const verification = await this.persistedVerification(tx, intent);

      // The revision in force and the re-proved target come first; the instant the publication is
      // decided at is sampled after them.
      const current = await this.issuance.currentPolicyInTransaction(tx, intent.companyId);
      if (current.kind === 'unavailable') return { kind: 'paused', reason: 'settings_unavailable' };
      // The case is re-proved, not assumed: a case that moved is no place to publish a prompt.
      const revalidated = await this.issuance.revalidateInTransaction(tx, intent);
      if (revalidated.kind === 'refused') return { kind: 'paused', reason: revalidated.reason };

      const at = this.now();
      // The immutable deadline is judged first, so a challenge that reached it ends even when its own
      // record says nothing about the window.
      if (at.getTime() >= intent.expiresAt.getTime()) {
        const withheld = await this.withhold(tx, intent, 'expired', at);
        return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
      }
      if (verification.kind === 'terminal') {
        // The challenge's own record already ended: no prompt is published behind it, and the bounded
        // withdrawal never writes that record, so a success is left exactly as it stands.
        const withheld = await this.withhold(tx, intent, 'unavailable', at);
        return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
      }
      if (verification.kind === 'absent') return { kind: 'paused', reason: 'verification_missing' };

      const effectiveExpiry = boundedChallengeExpiry(intent, current.policy, verification.expiresAt);
      if (at.getTime() >= effectiveExpiry.getTime()) {
        const withheld = await this.withhold(tx, intent, 'unavailable', at);
        return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
      }

      // The read authorization a case projection needs is its own scope, and it is judged here, at the
      // projection: the fixture guardrail grants local read, and an API-origin case access stays
      // locked until the later identity audit rather than publishing into a case it may not read.
      if (lockedGrantRefusal(locked.principal, locked.kid, READ_SCOPE, at) !== null) {
        return { kind: 'paused', reason: 'grant_not_live' };
      }

      const receipt = locked.receipt;
      if (receipt.messageId === null) return { kind: 'paused', reason: 'receipt_not_live' };

      const message: OutboundMessage = {
        contractVersion: CONTRACT_VERSION,
        messageId: verificationPromptMessageId(intent.intentId),
        companyId: intent.companyId,
        caseId: intent.caseId,
        // The exact admitted inbound this challenge belongs to.
        inReplyToMessageId: receipt.messageId,
        to: { channel: CHANNEL, address: locked.conversation.address },
        createdAt: utcIso(at),
        status: 'queued',
        content: { kind: 'text', text: VERIFICATION_PROMPT_TEXT },
        resolutionClaim: { kind: 'next_step', summary: VERIFICATION_PROMPT_TEXT },
      };

      const published = await this.publication.publishWithOrigin(tx.guard, message);

      // The guard decision is the last slow step before the prompt is written, so the instant the marker
      // is decided at is sampled again here, after it: a challenge that closed while the decision was
      // being taken is withheld instead of stamped, and the row it would have stored is not written.
      const writtenAt = this.now();
      if (writtenAt.getTime() >= effectiveExpiry.getTime()) {
        const withheld = await this.withhold(
          tx,
          intent,
          writtenAt.getTime() >= intent.expiresAt.getTime() ? 'expired' : 'unavailable',
          writtenAt,
        );
        return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
      }
      // The prompt is an outbound write against the same locked authority it was decided under, so both
      // grants have to still be live at this final instant, judged after that slow decision: one that
      // lapsed while the guard was deciding means no row is stored. A live challenge is not withheld
      // for it — a lapsed grant says nothing about the challenge — so the pass pauses and a later one
      // re-demands the authority it no longer has.
      if (
        lockedGrantRefusal(locked.principal, locked.kid, READ_SCOPE, writtenAt) !== null ||
        lockedGrantRefusal(locked.principal, locked.kid, SEND_SCOPE, writtenAt) !== null
      ) {
        return { kind: 'paused', reason: 'grant_not_live' };
      }
      if (published.kind === 'omitted' || published.origin === 'fallback') {
        // The prompt itself was not approved: either the platform's own fixed copy was approved in its
        // place, or both copies were refused. Neither is this challenge's prompt, so neither is
        // published as one — the challenge is withheld under the bounded policy, with its audit, its
        // pending record retired and its exact release, all in this same transaction.
        const withheld = await this.withhold(tx, intent, 'unavailable', writtenAt);
        return withheld.kind === 'withheld' ? { kind: 'withheld' } : { kind: 'retry', reason: 'serialization_conflict' };
      }

      await tx.messages.recordOutbound(
        published.message,
        storedProducer(published, { authorKind: 'system' }),
      );
      // The row and its single durable marker commit together. A marker that does not take means this
      // challenge's prompt is already accounted for by another writer, so the stored row must not
      // survive: the transaction rolls back and a later pass reads the row as it then stands.
      const prompted = await tx.issuance.markPrompted({
        companyId: intent.companyId,
        intentId: intent.intentId,
        expectedGeneration: intent.generation,
        at: writtenAt,
      });
      if (prompted.kind !== 'advanced') {
        throw new LifecycleRollback({ kind: 'retry', reason: 'serialization_conflict' });
      }
      // The prompt joins the conversation's transcript index in this same commit, as the assistant
      // turn the issuance itself proves: the stored row is the one this transaction published, it
      // replies to the admitted inbound of this exact `(C, M)`, and its recorded producer is the
      // system prompt. A stamp that refused would publish a prompt no page can show, so the whole
      // step rolls back and a later pass reads the queue as it then stands.
      const stamped = await tx.visibility.stamp({
        companyId: intent.companyId,
        conversationId: intent.conversationId,
        caseId: intent.caseId,
        messageId: published.message.messageId,
        role: 'assistant',
        provenance: 'issued_prompt',
      });
      if (stamped.kind === 'refused') {
        throw new LifecycleRollback({ kind: 'retry', reason: 'serialization_conflict' });
      }
      return { kind: 'published' };
    });

    switch (result.kind) {
      case 'published':
        return {
          kind: 'active',
          conversationId: candidate.conversationId,
          caseId: claimed.caseId,
          activated,
          prompted: true,
        };
      case 'withheld':
        return { kind: 'withheld', conversationId: candidate.conversationId };
      case 'paused':
        return { kind: 'paused', conversationId: candidate.conversationId, reason: result.reason };
      case 'retry':
        return { kind: 'retry', conversationId: candidate.conversationId, reason: result.reason };
    }
  }

  /**
   * The one scoped binding every stage of this pass takes: the exact admitted tuple, nothing granted.
   *
   * The hint names the receipt's current credential; it is re-read under the lock and never replaced by
   * another. The retention, the live receipt and the exact occupied turn are decided on the rows this
   * lock actually read. Authority is deliberately *not* judged here: a challenge that has reached its
   * deadline is retired on this structurally bound tuple alone, while every ordinary claim asks for the
   * approved send authority at its own freshly sampled instant.
   */
  private async lockedBinding(
    tx: ConciergeTransactionScope,
    candidate: IssuanceCandidate,
  ):
    Promise<
    | {
        readonly kind: 'locked';
        readonly principal: IntakePrincipal;
        readonly kid: IntakeKid;
        readonly conversation: IntakeConversation;
        readonly receipt: IntakeReceipt;
      }
    | { readonly kind: 'paused'; readonly reason: IssuanceLifecyclePause }
    | { readonly kind: 'retry'; readonly reason: 'serialization_conflict' }
  > {
    const kidId = candidate.eligibleKidId ?? candidate.admittingKidId;
    if (kidId === null) return { kind: 'paused', reason: 'credential_not_found' };

    const binding = await tx.intake.lockWorkBinding({
      companyId: candidate.companyId,
      endpoint: this.endpoint,
      principalId: candidate.principalId,
      kidId,
      ownerId: candidate.ownerId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      address: candidate.address,
    });
    if (binding.kind === 'credential_not_found') return { kind: 'paused', reason: 'credential_not_found' };
    if (binding.kind === 'conversation_not_found') return { kind: 'paused', reason: 'conversation_not_live' };

    const { principal, kid, conversation, receipt, turn } = binding;
    if (receipt === null) return { kind: 'paused', reason: 'receipt_not_live' };
    const at = this.now();
    if (lockedConversationRefusal(conversation, at) !== null) {
      return { kind: 'paused', reason: 'conversation_not_live' };
    }
    if (!isLiveReceipt(receipt, at)) return { kind: 'paused', reason: 'receipt_not_live' };
    if ((receipt.eligibleKidId ?? receipt.admittingKidId) !== kid.kidId) {
      return { kind: 'retry', reason: 'serialization_conflict' };
    }
    if (turn === null || turn.clientMessageId !== receipt.clientMessageId) {
      return { kind: 'retry', reason: 'serialization_conflict' };
    }
    return { kind: 'locked', principal, kid, conversation, receipt };
  }

  /** The answer for an attempt that threw: its own outcome, a race, or a retryable failure. */
  private settled(candidate: IssuanceCandidate, error: unknown): IssuanceLifecycleOutcome {
    if (error instanceof LifecycleRollback) return error.outcome as IssuanceLifecycleOutcome;
    if (isGuardUnavailable(error)) {
      return { kind: 'retry', conversationId: candidate.conversationId, reason: 'publication_unavailable' };
    }
    if (isRetryableRace(error)) {
      return { kind: 'retry', conversationId: candidate.conversationId, reason: 'serialization_conflict' };
    }
    return { kind: 'retry', conversationId: candidate.conversationId, reason: 'serialization_conflict' };
  }
}

/** A genuine race: two writers of one unique row, or a transaction PostgreSQL aborted. */
function isRetryableRace(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '40001' || code === '40P01' || code === '23505' || code === 'P2002' || code === 'P2034';
}

/** A guard that could not decide: nothing may be published, and nothing is refused either. */
function isGuardUnavailable(error: unknown): boolean {
  return (error as { name?: unknown } | null | undefined)?.name === 'GuardUnavailableError';
}

/** The deadline the current revision implies for this intent, counted from when it started. */
function policyDeadline(
  intent: IssuanceIntent,
  policy: Parameters<typeof challengeExpiry>[1],
): Date {
  return new Date(challengeExpiry(intent.startedAt.toISOString(), policy));
}

/**
 * The whole window this intent's challenge may still be answered or prompted in.
 *
 * The immutable deadline it was prepared with, the deadline the revision now in force implies, and —
 * when the challenge has one — the deadline its own persisted pending record carries are all caps, and
 * the earliest of them wins. None of them can extend another: a loosened revision cannot lengthen the
 * immutable deadline, and nothing can lengthen a window that was written shorter.
 */
function boundedChallengeExpiry(
  intent: IssuanceIntent,
  policy: Parameters<typeof challengeExpiry>[1],
  verificationExpiry: Date | null,
): Date {
  const revisionBound = earliestDate(policyDeadline(intent, policy), intent.expiresAt);
  return verificationExpiry === null ? revisionBound : earliestDate(revisionBound, verificationExpiry);
}

/** The earlier of two instants. */
function earliestDate(left: Date, right: Date): Date {
  return left.getTime() <= right.getTime() ? left : right;
}

/** One whole integer option, or its default; anything else is a construction fault. */
function bounded(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`the ${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** An outcome one short transaction has to roll its own writes back to stand for. */
class LifecycleRollback extends Error {
  readonly outcome: { readonly kind: 'retry'; readonly reason: 'serialization_conflict' };

  constructor(outcome: { readonly kind: 'retry'; readonly reason: 'serialization_conflict' }) {
    super('the issuance lifecycle step was rolled back');
    this.name = 'LifecycleRollback';
    this.outcome = outcome;
  }
}
