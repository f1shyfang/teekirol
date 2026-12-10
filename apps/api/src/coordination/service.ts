import { randomUUID } from 'node:crypto';

import {
  buildConciergeReply,
  deterministicUuid,
  deriveCoordinationView,
  type CoordinationOutcome,
  type CoordinationView,
} from '@teekirol/integrations';
import type {
  CoordinationCaseGateState,
  CoordinationCaseProjection,
  CoordinationRun,
  CoordinationScope,
  CoordinationStore,
  OutreachAnswer,
  OutreachConsent,
  OutreachDelivery,
  OutreachDirectoryEntry,
  OutreachDirectoryPort,
  OutreachEvidence,
  OutreachPublication,
  ServiceCase,
} from '@teekirol/shared-types';
import type {
  CoordinationContentGuardPort,
  CoordinationCoordinator,
  CoordinationPublicationContentInput,
  MaintenanceReport,
} from '@teekirol/workflow-engine/coordination';

import type { ConciergeConfig } from '../concierge/config.js';
import type {
  CoordinationOperatorView,
  CoordinationReconciledView,
  CoordinationResumeResult,
  VerifiedCaseContext,
} from './ports.js';
import { renderedPublicationText } from './content-guard.js';

/**
 * The API's coordination adapter.
 *
 * This is a composition and projection layer, not an engine. Every decision — whether a
 * proposal may be made, whether a send may leave, how a reply is matched, what an
 * ambiguous outcome means, when work is expired or reconciled — belongs to
 * `@teekirol/workflow-engine/coordination`, which writes through the PostgreSQL
 * coordination repositories from `@teekirol/db`. This class does four things and no more:
 *
 * 1. turns the verified chat context into the coordinator's typed input, so a customer
 *    action is bound to the case, actor, session binding and verification the gateway
 *    resolved;
 * 2. adds customer-facing copy for a refusal, without inventing an outcome;
 * 3. projects what the records say into the panel the customer and the operator read;
 * 4. projects a published answer once into the case transcript.
 *
 * There is no second ledger, no in-memory run store and no fallback dispatcher here: if the
 * coordinator refuses, nothing is sent, and every state the panel shows is read back from
 * the durable rows.
 */

export interface CoordinationServiceOptions {
  readonly config: ConciergeConfig;
  /** The workflow engine's deterministic coordinator. The API adds no dispatch logic. */
  readonly coordinator: CoordinationCoordinator;
  /** The store the coordinator dispatches against: PostgreSQL only. */
  readonly store: CoordinationStore;
  /**
   * The platform content guard, the same port the coordinator's boundaries call.
   *
   * The engine decides what may become durable; this service asks the same port again about
   * what is already stored, because the panel reads rows written by earlier revisions and
   * before this boundary existed at all, and a revision published since can tighten. It is
   * required, and it has no unchecked default: a panel with no guard to consult could only
   * show the stored copy untested.
   */
  readonly contentGuard: CoordinationContentGuardPort;
  /** The versioned fixture directory release the proposal names. */
  readonly directory: OutreachDirectoryPort;
  /** The company-scoped case read: ownership, status and participants. */
  readonly cases: { readCase(companyId: string, caseId: string): Promise<ServiceCase | null> };
  /**
   * Appends the customer-visible answer to the case transcript, idempotent by message id.
   *
   * This is the transcript's own guarded writer, so it answers with the stored message or with
   * null when the write was refused. Null is a refusal: nothing was posted.
   */
  readonly publishMessage: (
    message: ReturnType<typeof buildConciergeReply>,
  ) => Promise<unknown | null>;
  readonly clock: { now(): string };
  readonly log?: (line: string) => void;
}

export interface CoordinationActionResult {
  readonly outcome: CoordinationOutcome;
  readonly detail: string;
  readonly view: CoordinationView;
}

const ANSWER_TEXT: Readonly<Record<OutreachAnswer, string>> = {
  yes: 'They answered yes, they offer step-free entry.',
  no: 'They answered no, they do not offer step-free entry.',
  unknown: 'They did not confirm whether they offer step-free entry.',
};

const SOURCE_SENTENCE =
  'Merchant inquiry: one directory merchant, emailed the exact question the customer approved.';

/**
 * What the customer reads when an earlier send is still unresolved.
 *
 * No new question may start while one disclosure to the merchant may still be in flight, so
 * the panel says so and offers nothing to press until the send is settled. The copy names a
 * send whose delivery is unconfirmed: it may have reached the merchant, so it never claims
 * that a message left, and it never says nothing was sent about the case as a whole.
 */
const UNRESOLVED_SEND_DETAIL =
  'We are still confirming an earlier message to this merchant. You can ask again once it is confirmed, or an adviser can check it.';

/** What an operator is told when the resume is asked about a case nothing holds. */
const RESUME_NOT_HELD_DETAIL =
  'The inquiry is not waiting on a person any more, so nothing was resumed. Reload the case to see its current state.';

const RESUME_DISABLED_DETAIL = 'This feature is not enabled on this deployment.';

const RESUME_UNSETTLED_SEND_DETAIL =
  'A merchant send may still be in flight. Reconcile the send, then resume the inquiry.';

const RESUME_NOT_A_SEND_DETAIL =
  'The inquiry was held for review over something a receipt cannot settle. Decide the answer, then start a fresh question with the customer.';

const RESUME_UNCHECKED_DETAIL =
  'The inquiry could not be checked, so it is not offered. Reload the case and try again.';

/**
 * What this case still holds potentially effective, read from the coordination records.
 *
 * The coordinator answers for the whole case, across every run it recorded, and it decides
 * what counts: a prepared intent that cannot have left and an acknowledged or failed send are
 * not effects anyone has to wait for. Nothing here re-decides that from a run status, so a
 * cancelled run does not release a case whose send may still land, and a deployment whose team
 * keys are missing or whose team flow is switched off is held to the same rule as one that has
 * them: no coordinator is not evidence that nothing was sent.
 *
 * Callers pass the transaction scope they are already in, so the check runs under the
 * ServiceCase lock the coordination writers take rather than beside it.
 */
export async function merchantEffectBlocker(input: {
  readonly companyId: string;
  readonly caseId: string;
  readonly coordination: CoordinationScope['coordination'];
}): Promise<string | null> {
  return outstandingBlockerFor(
    await input.coordination.deliveries.listOutstandingForCase(input.companyId, input.caseId),
  );
}

interface CaseRecords {
  readonly consent: OutreachConsent | null;
  readonly run: CoordinationRun | null;
  readonly delivery: OutreachDelivery | null;
  /** Every send this case left potentially effective, from any run. */
  readonly outstanding: readonly OutreachDelivery[];
  readonly evidence: readonly OutreachEvidence[];
  readonly publication: OutreachPublication | null;
}

/**
 * One stored result as the customer surface may show it.
 *
 * `publication` and `text` are both null when the result is suppressed: the guard withheld it,
 * could not decide it, or the row no longer belongs to this case. A suppressed result is not
 * deleted and not republished — it simply is not shown.
 */
interface PublicationDecision {
  readonly publication: OutreachPublication | null;
  /** The exact customer copy the guard admitted; the same string the transcript posts. */
  readonly text: string | null;
}

const SUPPRESSED_PUBLICATION: PublicationDecision = { publication: null, text: null };

/** Whether the console may offer the resume, and why it may not. */
export interface CoordinationResumeReadiness {
  readonly offered: boolean;
  /**
   * Why the control is not offered, in an operator's words — or null when there is nothing to
   * explain, which is every state outside operator review.
   */
  readonly reason: string | null;
}

/**
 * A refusal from the coordinator, in words a customer can act on.
 *
 * The raw reason is logged, not shown: it names internal checks, and the customer only
 * needs the decision and what to do next. Nothing here upgrades a refusal into a success.
 */
function refusalCopy(reason: string): { readonly outcome: CoordinationOutcome; readonly detail: string } {
  if (/feature flag|policy/i.test(reason)) {
    return { outcome: 'blocked', detail: 'This feature is not enabled on this deployment.' };
  }
  // The coordinator holds a new question while an earlier send of this case may still land.
  // The earlier message may or may not have left, so the copy says what is unconfirmed and
  // what happens next, without claiming a send the records do not prove.
  if (/earlier message|reconciled before a new inquiry/i.test(reason)) {
    return { outcome: 'blocked', detail: UNRESOLVED_SEND_DETAIL };
  }
  if (/operator owns|handoff|automation/i.test(reason)) {
    return {
      outcome: 'blocked',
      detail: 'An adviser is handling this request, so nothing is sent automatically.',
    };
  }
  if (/verification|principal|session|different/i.test(reason)) {
    return { outcome: 'blocked', detail: 'Confirm it is you before asking about a merchant.' };
  }
  if (/terms|digest/i.test(reason)) {
    return {
      outcome: 'stale',
      detail: 'The terms changed since you opened this page. Check the merchant and the question again.',
    };
  }
  if (/expired|closed|cancelled|declined|approved|does not exist|not open/i.test(reason)) {
    return { outcome: 'stale', detail: 'That approval is closed. Ask again to see fresh terms.' };
  }
  return { outcome: 'blocked', detail: 'We could not start that question, so no new message was sent.' };
}

/**
 * A closed inquiry's own outcome, in the customer's words.
 *
 * A replayed initiation resolves to the question it named, so the customer is told what
 * happened to that question instead of being shown a decision that is no longer open. The
 * coordinator reports a granted approval that lapsed before maintenance marked it as expired,
 * so the closing copy is read from that answer and not from a stored status that still looks
 * open. Only an approval that was never granted can be described as decided by nobody: one
 * that was granted may have reached the merchant first, and the copy does not deny it.
 */
function closedCopy(status: OutreachConsent['status']): string {
  if (status === 'revoked' || status === 'declined') {
    return 'That approval is closed. Ask again to see fresh terms.';
  }
  if (status === 'proposed') {
    return 'That approval expired before you decided. Ask again to see fresh terms.';
  }
  return 'That approval expired. Ask again to see fresh terms.';
}

export class CoordinationService {
  private readonly options: CoordinationServiceOptions;
  private readonly log: (line: string) => void;

  constructor(options: CoordinationServiceOptions) {
    this.options = options;
    this.log = options.log ?? ((line) => console.log(line));
  }

  private get config(): ConciergeConfig {
    return this.options.config;
  }

  private get companyId(): string {
    return this.config.companyId;
  }

  private now(): string {
    return this.options.clock.now();
  }

  /** New inquiries and consents require the opt-in flag: off by default. */
  get enabled(): boolean {
    return this.config.team.enabled && this.config.team.fixture !== null;
  }

  /** The fixture merchant boundary, including both callback proofs. */
  get configured(): boolean {
    return this.config.team.configured && this.config.team.fixture !== null;
  }

  // ------------------------------------------------------------------- customer surface

  /** The panel for one verified case, or the offer to start one. */
  async view(context: VerifiedCaseContext | null): Promise<CoordinationView> {
    const now = this.now();
    const caseId = context?.caseId ?? null;
    if (caseId === null) {
      return deriveCoordinationView({
        now,
        available: false,
        consent: null,
        recipient: null,
        operatorOwnsCase: false,
      });
    }

    const records = await this.read(caseId);
    const serviceCase = await this.options.cases.readCase(this.companyId, caseId);
    const operatorOwnsCase =
      serviceCase !== null && (serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused);
    const terminal =
      serviceCase !== null && (serviceCase.status === 'resolved' || serviceCase.status === 'closed');
    const projection = records.consent === null && records.run === null
      ? undefined
      : await this.coordinator().status({ companyId: this.companyId, caseId });
    // Repair the transcript projection if a publication happened while this process was
    // down, and decide the stored result while doing it: the guard's verdict is what the
    // panel and the transcript may both show. It is keyed by the publication id, so a repeat
    // writes nothing.
    const projected = await this.projectResults(caseId, records);
    // The guard's verdict decides what the panel may read, not only what the transcript posts.
    // A denied result still exists in the records with its attribution, answer and question, so
    // the projection that reached here is replaced rather than trusted field by field: what is
    // left is the state a person now has to check, the case's outstanding effect read across
    // every run exactly as the coordinator computes it, and a scope-only reason nothing shows.
    const publicationSuppressed = projected?.publication === null;
    const safeProjection: CoordinationCaseProjection | undefined = publicationSuppressed
      ? {
          caseState: 'needs_review',
          reason: 'the stored result was not shown, so an operator has to check it',
          pendingEffect: records.outstanding.length > 0,
        }
      : projection;
    const answeredAt = this.answeredAt(records, projected);

    // A send this case left unresolved blocks a new question even when the invitation that
    // started it is closed: two disclosures to one merchant must never overlap because the
    // later inquiry looks quiet. The customer is told why, rather than left without a control.
    const unresolved = records.outstanding.length > 0;

    return deriveCoordinationView({
      now,
      available:
        this.enabled &&
        !terminal &&
        !operatorOwnsCase &&
        records.publication === null &&
        !unresolved &&
        startable(records.consent, now),
      ...(unresolved && records.publication === null
        ? { availableDetail: UNRESOLVED_SEND_DETAIL }
        : {}),
      // A denied result is not a live inquiry: neither the stored consent nor the directory
      // release behind it may put a merchant's name back into the panel.
      consent: publicationSuppressed ? null : records.consent,
      recipient: publicationSuppressed ? null : await this.entry(),
      operatorOwnsCase: operatorOwnsCase || terminal,
      ...(safeProjection === undefined ? {} : { projection: safeProjection }),
      ...(records.delivery?.acknowledgedAt === undefined
        ? {}
        : { sentAt: records.delivery.acknowledgedAt }),
      ...(answeredAt === null ? {} : { answeredAt }),
    });
  }

  /** Ask the server to propose one merchant question with exact terms. */
  async propose(context: VerifiedCaseContext, requestId?: string): Promise<CoordinationActionResult> {
    if (!this.enabled) {
      return this.result('blocked', 'This feature is not enabled on this deployment.', context);
    }
    const blocked = await this.customerGate(context);
    if (blocked !== null) return this.result('blocked', blocked, context);

    const fixture = this.config.team.fixture;
    if (fixture === null) return this.result('blocked', 'No fixture merchant is configured.', context);

    // An unresolved send of this case blocks a genuinely new question, and the coordinator
    // decides that inside its own transaction, under the case lock, after it has looked the
    // request id up. Reading it here instead would refuse a repeat of an initiation that has
    // closed before that replay could be answered with the question it named, so the API asks
    // no early question about outstanding effects and reports the coordinator's answer.
    const before = await this.read(context.caseId);
    const outcome = await this.coordinator().propose({
      companyId: this.companyId,
      caseId: context.caseId,
      actorId: context.actorId,
      sessionBinding: context.sessionBinding,
      verificationId: context.verificationId,
      // The initiating request. A repeat of the same customer request resolves to the
      // stored outcome instead of opening a second one. A request that names no id is a new
      // initiation, so it gets a fresh one: reusing a per-case key would let a late retry
      // land on a closed inquiry and be answered as though it were that inquiry.
      requestId: requestId ?? randomUUID(),
      merchantRef: fixture.merchantRef,
    });
    if (outcome.kind === 'refused') {
      this.log(`coordination: propose refused for case ${context.caseId}: ${outcome.reason}`);
      const copy = refusalCopy(outcome.reason);
      return this.result(copy.outcome, copy.detail, context);
    }
    // The initiating request already produced an inquiry that has closed: the coordinator
    // returns that proposal as it stands, so the customer is told what happened to the
    // question they asked instead of being shown fresh terms under an old request.
    if (outcome.kind === 'closed') {
      return this.result('stale', closedCopy(outcome.status), context);
    }

    const already = before.consent !== null && before.consent.proposalId === outcome.proposalId;
    return this.result(
      already ? 'already_recorded' : 'recorded',
      already
        ? before.consent?.status === 'active'
          ? 'You already approved this question.'
          : 'The question is ready for your decision below.'
        : 'Check who we would contact, the exact question and when the approval expires.',
      context,
    );
  }

  /** The customer's affirmative consent to the exact terms on screen. */
  async consent(
    context: VerifiedCaseContext,
    input: { readonly proposalId: string; readonly consentDigest: string },
  ): Promise<CoordinationActionResult> {
    if (!this.enabled) {
      return this.result('blocked', 'This feature is not enabled on this deployment.', context);
    }
    const stored = await this.findConsent(input.proposalId);
    if (stored === null || stored.caseId !== context.caseId || stored.companyId !== this.companyId) {
      return this.result('not_available', 'That question is not available in this conversation.', context);
    }
    if (stored.consentDigest !== input.consentDigest) {
      return this.result(
        'stale',
        'The terms changed since you opened this page. Check the merchant and the question again.',
        context,
      );
    }
    if (stored.status === 'active') {
      return this.result('already_recorded', 'You already approved this question.', context);
    }
    if (stored.status !== 'proposed') {
      return this.result('not_available', 'That approval is closed. Ask again to see fresh terms.', context);
    }
    const blocked = await this.customerGate(context);
    if (blocked !== null) return this.result('blocked', blocked, context);

    const outcome = await this.coordinator().consent({
      companyId: this.companyId,
      caseId: context.caseId,
      proposalId: input.proposalId,
      consentDigest: input.consentDigest,
      actorId: context.actorId,
      sessionBinding: context.sessionBinding,
      verificationId: context.verificationId,
    });
    if (outcome.kind === 'refused') {
      this.log(`coordination: consent refused for case ${context.caseId}: ${outcome.reason}`);
      const copy = refusalCopy(outcome.reason);
      return this.result(copy.outcome, copy.detail, context);
    }

    // Wake the run now so the customer's next screen reflects the send boundary, whatever
    // the gate decided. Nothing is sent from this process directly.
    await this.coordinator().runDueWork(this.companyId);
    return this.result(
      outcome.alreadyConsented ? 'already_recorded' : 'recorded',
      'We are contacting the merchant with the question you approved.',
      context,
    );
  }

  /** The customer declines the proposal. Nothing is sent and the proposal is closed. */
  async decline(context: VerifiedCaseContext, proposalId: string): Promise<CoordinationActionResult> {
    const stored = await this.findConsent(proposalId);
    if (stored === null || stored.caseId !== context.caseId || stored.companyId !== this.companyId) {
      return this.result('not_available', 'That question is not available in this conversation.', context);
    }
    if (stored.status !== 'proposed') {
      return this.result('not_available', 'That question is already closed.', context);
    }

    const outcome = await this.coordinator().cancel({
      companyId: this.companyId,
      caseId: context.caseId,
      proposalId,
      reason: 'the customer declined to contact the merchant',
      actorId: context.actorId,
      actorKind: 'customer',
      sessionBinding: context.sessionBinding,
      // A decline is its own state: the proposal closes as declined and can never be
      // granted afterwards, unlike a revocation of a grant that was never made.
      decline: true,
    });
    if (outcome.kind !== 'declined') {
      this.log(`coordination: decline for case ${context.caseId} was not recorded (${outcome.kind})`);
      return this.result('not_available', 'That question is already closed.', context);
    }
    return this.result('recorded', 'No message was sent for this question. You can ask again at any time.', context);
  }

  /** Cancel the inquiry. This stops future sends; it cannot recall a message that left. */
  async cancel(context: VerifiedCaseContext, proposalId?: string): Promise<CoordinationActionResult> {
    const records = await this.read(context.caseId);
    if (records.consent === null) {
      return this.result('not_available', 'There is no merchant question to cancel.', context);
    }
    if (proposalId !== undefined && proposalId !== records.consent.proposalId) {
      // The control was rendered for an inquiry that has already closed. Cancelling the one
      // shown now would be a decision the customer never saw, so nothing is cancelled.
      return this.result(
        'stale',
        'That question had already closed. Check the inquiry shown here before cancelling again.',
        context,
      );
    }
    if (records.publication !== null) {
      return this.result('blocked', 'The merchant already answered, so there is nothing to cancel.', context);
    }

    const outcome = await this.coordinator().cancel({
      companyId: this.companyId,
      caseId: context.caseId,
      proposalId: records.consent.proposalId,
      reason: 'the customer cancelled the inquiry',
      actorId: context.actorId,
      actorKind: 'customer',
      sessionBinding: context.sessionBinding,
    });
    if (outcome.kind === 'not_found') {
      return this.result('not_available', 'There is no merchant question to cancel.', context);
    }
    if (outcome.kind === 'refused') {
      this.log(`coordination: cancel refused for case ${context.caseId}: ${outcome.reason}`);
      const copy = refusalCopy(outcome.reason);
      return this.result(copy.outcome, copy.detail, context);
    }
    return this.result(
      'recorded',
      'Cancelled. No further message will be sent. A message that already left cannot be recalled.',
      context,
    );
  }

  // ---------------------------------------------------------------------- operator view

  /**
   * The inquiry as the operator console reads it.
   *
   * A claim on the case is not an approval and not a consent: this view reports what the
   * records say, and the cancel and reconcile actions below only call the coordinator.
   */
  async operatorView(caseId: string): Promise<CoordinationOperatorView | null> {
    const records = await this.read(caseId);
    if (records.consent === null && records.run === null) return null;

    const projection: CoordinationCaseProjection | null =
      records.consent === null && records.run === null
        ? null
        : await this.coordinator().status({ companyId: this.companyId, caseId });
    const evidence =
      records.evidence.find((row) => row.state === 'accepted') ?? records.evidence.at(-1) ?? null;
    // The send this case still holds, whether or not the run it belongs to is the latest one:
    // an inquiry raised again after a closed one must not hide the earlier effect.
    const outstanding = records.outstanding[0] ?? null;
    const resume = await this.resumeReadiness(caseId, records);

    return {
      state: projection?.caseState ?? 'pending',
      source: SOURCE_SENTENCE,
      merchantDisplayName: records.consent?.terms.merchantDisplayName ?? null,
      question: records.consent?.terms.question ?? null,
      consentStatus: records.consent?.status ?? null,
      consentExpiresAt: records.consent?.terms.expiresAt ?? null,
      consentedAt: records.consent?.consentedAt ?? null,
      pendingEffect: projection?.pendingEffect === true || outstanding !== null,
      deliveryState: outstanding?.state ?? records.delivery?.state ?? null,
      publication: records.publication?.outcome ?? null,
      answer: evidence?.answer ?? null,
      evidenceState: evidence?.state ?? null,
      nextStep: operatorNextStep(records),
      canCancel:
        records.consent !== null &&
        (records.consent.status === 'proposed' || records.consent.status === 'active') &&
        records.publication === null,
      // The check resolves whatever this case left potentially effective, so the control is
      // offered exactly when the coordinator's own query names something to settle.
      canReconcile: outstanding !== null,
      canResume: resume.offered,
      resumeBlockedReason: resume.reason,
      releaseBlockedReason: outstandingBlockerFor(records.outstanding),
    };
  }

  /** Operator cancellation: blocks future sends and leaves any in-flight effect visible. */
  async operatorCancel(input: {
    readonly caseId: string;
    readonly actorId: string;
    readonly reason: string;
  }): Promise<CoordinationOperatorView | null> {
    const records = await this.read(input.caseId);
    if (records.consent === null && records.run === null) return null;
    if (records.publication === null) {
      await this.coordinator().cancel({
        companyId: this.companyId,
        caseId: input.caseId,
        ...(records.consent === null ? {} : { proposalId: records.consent.proposalId }),
        reason: input.reason,
        actorId: input.actorId,
        actorKind: 'operator',
      });
    }
    return this.operatorView(input.caseId);
  }

  /**
   * Resolve this case's ambiguous send from the transport's own record.
   *
   * One case, one decision: the coordinator looks each outstanding key of this case up in the
   * transport's record and decides from that answer, so the operator's explicit check reaches
   * no other case and dispatches nothing. It never infers delivery from a timeout.
   *
   * What it reports is the settlement the coordinator counted, which is the only number that
   * says what this call wrote: a receipt another pass recorded first is not this operator's
   * settlement, so a before-and-after difference here is never turned into one. The case's own
   * count before and after the pass is reported beside it as context, which is what lets the
   * console say that something else had already settled the send.
   */
  async operatorReconcile(input: {
    readonly caseId: string;
    readonly actorId: string;
  }): Promise<CoordinationReconciledView | null> {
    const before = await this.read(input.caseId);
    if (before.consent === null && before.run === null) return null;

    const report = await this.coordinator().reconcileCase(this.companyId, input.caseId);
    const after = await this.read(input.caseId);
    const view = await this.operatorView(input.caseId);
    if (view === null) return null;
    const outstandingBefore = before.outstanding.length;
    const outstandingAfter = after.outstanding.length;
    this.log(
      `coordination: operator ${input.actorId} reconciled case ${input.caseId}: ` +
        `${outstandingBefore} outstanding before, ${outstandingAfter} after, ` +
        `${report.reconciled} settled by this check`,
    );

    return {
      ...view,
      reconciliation: {
        caseId: input.caseId,
        outstandingBefore,
        outstandingAfter,
        reconciled: report.reconciled,
      },
    };
  }

  /**
   * Re-open this case's held inquiry, as a deliberate operator act.
   *
   * The inquiry stays stopped for everyone until an operator does this: an operator's claim
   * on the case pauses automation, and neither a receipt nor a reply re-opens the run. What
   * this call adds is the one transition a person may make — the coordinator's release with
   * `resume: true`, which locks the case, re-reads every effect the case left and the run it
   * would move, and refuses if anything is still uncertain.
   *
   * The API refuses first what the records already disqualify, so the control and the request
   * share one rule; the coordinator's answer is still the decision, and its reason is what the
   * operator is told. Re-opening this run is the whole of the act: it wakes no tenant-wide
   * pass and projects nothing, so no other case moves because an operator resumed this one. A
   * merchant answer that was received while the run was stopped is interpreted by the next
   * maintenance pass or the next signed reply, and until then the inquiry waits for its reply.
   */
  async operatorResume(input: {
    readonly caseId: string;
    readonly actorId: string;
  }): Promise<CoordinationResumeResult> {
    const before = await this.read(input.caseId);
    if (before.consent === null && before.run === null) return { kind: 'not_found' };

    const readiness = await this.resumeReadiness(input.caseId, before);
    if (!readiness.offered) {
      return { kind: 'refused', detail: readiness.reason ?? RESUME_NOT_HELD_DETAIL };
    }

    const released = await this.coordinator().release({
      companyId: this.companyId,
      caseId: input.caseId,
      operatorId: input.actorId,
      resume: true,
    });
    if (released.kind === 'not_found') return { kind: 'not_found' };
    if (released.kind === 'refused') {
      // The transition is the authority: what it read while holding the case lock outranks
      // what this request saw before it, so its reason is reported rather than a guess.
      this.log(`coordination: resume refused for case ${input.caseId}: ${released.reason}`);
      return { kind: 'refused', detail: resumeRefusalDetail(released.reason) };
    }

    const view = await this.operatorView(input.caseId);
    if (view === null) return { kind: 'not_found' };
    this.log(
      `coordination: operator ${input.actorId} resumed the inquiry on case ${input.caseId} ` +
        `(run ${released.runId}: ${before.run?.status ?? 'unknown'} to ${released.state})`,
    );
    return { kind: 'resumed', view };
  }

  /** Non-null when a send may be in flight or unresolved: operator release must wait. */
  async releaseBlocker(caseId: string): Promise<string | null> {
    return this.options.store.transaction(this.companyId, (scope) =>
      merchantEffectBlocker({
        companyId: this.companyId,
        caseId,
        coordination: scope.coordination,
      }),
    );
  }

  // ------------------------------------------------------------------------ maintenance

  /** One maintenance pass: expiry, retention, reconciliation, overdue runs and due work. */
  async maintenance(): Promise<MaintenanceReport> {
    return this.coordinator().maintenance(this.companyId);
  }

  /**
   * Wake the work a reply unlocked, then project whatever it published.
   *
   * The coordinator decides the join; this only runs one due-work pass and asks the
   * transcript projection to catch up, so a customer who reloads sees the answer without
   * waiting for the next sweep.
   */
  async afterReply(evidenceId: string | undefined): Promise<void> {
    await this.coordinator().runDueWork(this.companyId);
    if (evidenceId === undefined) return;
    const evidence = await this.options.store.transaction(this.companyId, (scope) =>
      scope.coordination.evidence.findById(this.companyId, evidenceId),
    );
    if (evidence === null) return;
    await this.projectResults(evidence.caseId, await this.read(evidence.caseId));
  }

  // ------------------------------------------------------------------------- internals

  private coordinator(): CoordinationCoordinator {
    return this.options.coordinator;
  }

  private async read(caseId: string): Promise<CaseRecords> {
    return this.options.store.transaction(this.companyId, async (scope) => {
      const consent = await scope.coordination.consents.findForCase(this.companyId, caseId);
      // Read before the run: an unresolved send belongs to the case, not to whichever run is
      // latest, and a case whose latest invitation closed must still report it.
      const outstanding = await scope.coordination.deliveries.listOutstandingForCase(
        this.companyId,
        caseId,
      );
      const run = await scope.coordination.runs.findLatestForCase(this.companyId, caseId);
      if (run === null) {
        return { consent, run: null, delivery: null, outstanding, evidence: [], publication: null };
      }
      const delivery = await scope.coordination.deliveries.findForRun(this.companyId, run.runId);
      const evidence = await scope.coordination.evidence.listForRun(this.companyId, run.runId);
      const publication = await scope.coordination.publications.findForRun(this.companyId, run.runId);
      return { consent, run, delivery, outstanding, evidence, publication };
    });
  }

  private async findConsent(proposalId: string): Promise<OutreachConsent | null> {
    return this.options.store.transaction(this.companyId, (scope) =>
      scope.coordination.consents.findByProposal(this.companyId, proposalId),
    );
  }

  /**
   * Whether the resume may be offered for this inquiry, and why not.
   *
   * The decision belongs to the coordinator: it reads the send gate's own facts under the case
   * lock and writes nothing, so one gate decides both the control and the transition. This layer
   * asks it about the case the console selected and shows its answer; it does not restate the gate
   * itself, because a second, partial copy of the gate is how a console comes to offer what the
   * transition refuses.
   *
   * Nothing is offered outside operator review, and nothing is explained there either: an
   * answered, cancelled or waiting inquiry has no control to justify, so the section stays
   * quiet rather than repeating a rule at every state. A preview that cannot answer withholds the
   * control and says so, rather than assuming the inquiry is eligible.
   */
  private async resumeReadiness(caseId: string, records: CaseRecords): Promise<CoordinationResumeReadiness> {
    if (!this.enabled) return { offered: false, reason: RESUME_DISABLED_DETAIL };
    const run = records.run;
    if (run === null || run.status !== 'needs_review') return { offered: false, reason: null };

    try {
      const blocked = await this.coordinator().resumeBlocker({ companyId: this.companyId, caseId });
      return blocked === null
        ? { offered: true, reason: null }
        : { offered: false, reason: resumeRefusalDetail(blocked) };
    } catch {
      // A preview that cannot answer is not a reason to offer the control: the operator is
      // told the inquiry could not be checked rather than that it is ready.
      return { offered: false, reason: RESUME_UNCHECKED_DETAIL };
    }
  }

  /**
   * When the merchant's answer was received, from the record that keeps it.
   *
   * The publication carries the received time, so a published answer keeps its own timestamp
   * after its evidence row is purged and after a reconnect. Publications written before that
   * field existed have no time of their own: for those, the evidence that publication names is
   * the only authority left, and when it is gone the panel reports no time rather than taking
   * one from a different answer.
   */
  private answeredAt(records: CaseRecords, projected: PublicationDecision | null): string | null {
    const publication = records.publication;
    // A suppressed result is not an answer the customer may read, so the panel reports no
    // received time for it: the stored row stays, and the status claims nothing from it.
    if (publication !== null && projected !== null && projected.publication === null) return null;
    if (publication !== null && publication.answeredAt !== undefined) return publication.answeredAt;
    return this.answeredEvidence(records)?.receivedAt ?? null;
  }

  private answeredEvidence(records: CaseRecords): OutreachEvidence | null {
    const publication = records.publication;
    // Only the evidence the publication names can date the answer it publishes. Another
    // accepted row of the same run may be a different answer with a different received time,
    // so it is never chosen as a stand-in, and a publication with no evidence id of its own
    // reports no time rather than borrowing one.
    if (publication === null || publication.evidenceId === undefined) return null;
    return records.evidence.find((row) => row.evidenceId === publication.evidenceId) ?? null;
  }

  /** The directory entry the configured release names, for the panel's recipient line. */
  private async entry(): Promise<OutreachDirectoryEntry | null> {
    const fixture = this.config.team.fixture;
    if (fixture === null) return null;
    return this.options.directory.resolve({
      companyId: this.companyId,
      directoryId: fixture.directoryId,
      directoryVersion: fixture.directoryVersion,
      merchantRef: fixture.merchantRef,
    });
  }

  /** Common customer gates: the feature, the case and who owns it. */
  private async customerGate(context: VerifiedCaseContext): Promise<string | null> {
    if (!this.enabled) return 'This feature is not enabled on this deployment.';
    if (context.companyId !== this.companyId) return 'This conversation is not available.';
    const serviceCase = await this.options.cases.readCase(this.companyId, context.caseId);
    if (serviceCase === null) return 'This request is not available in this conversation.';
    if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') {
      return 'This request is finished. Choose Start a new chat to make another request.';
    }
    if (serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused) {
      return 'An adviser is handling this request, so nothing is sent automatically.';
    }
    return null;
  }

  /**
   * Decide one stored result, then project it into the case transcript once.
   *
   * The publication is the record; the transcript line is its presentation. The guard decides
   * first, under the case row lock the coordination writers take, in the same company-scoped
   * transaction the readers use: the case is looked up for its association with this result,
   * the current publication for that run is re-read (a row that moved or vanished is not
   * shown), and the exact copy, its attribution and the case's ownership are what the
   * decision covers. Only an allow reaches the panel and the transcript; a withhold or an
   * unavailable guard suppresses the result without deleting it or inventing a substitute.
   *
   * The message id is derived from the publication id, so the write is idempotent and a
   * retried join, a restart or a panel refresh cannot post the answer twice. The transcript
   * writer is guarded in its own right and answers null when it refuses, which is reported
   * rather than counted as a posted line.
   */
  private async projectResults(
    caseId: string,
    records: CaseRecords,
  ): Promise<PublicationDecision | null> {
    const publication = records.publication;
    if (publication === null) return null;

    const decision = await this.decidePublication(caseId, publication);
    const admitted = decision.publication;
    if (admitted === null || decision.text === null) return decision;

    const serviceCase = await this.options.cases.readCase(this.companyId, caseId);
    if (serviceCase === null) return decision;
    if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') return decision;
    // A case an operator holds, or whose automation is paused, gets no new transcript line: the
    // result stays on the case for the person already reading it.
    if (serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused) return decision;

    const address = webChatAddressOf(serviceCase);
    if (address === null) {
      this.log(`coordination: case ${caseId} has no web chat address; the result stays on the case`);
      return decision;
    }

    const displayName = admitted.attribution?.displayName ?? 'the merchant';
    const recorded = await this.options.publishMessage(
      buildConciergeReply({
        companyId: this.companyId,
        caseId,
        to: address,
        text: decision.text,
        claim: {
          kind: 'answer_from_record',
          sourceRecord:
            admitted.attribution === undefined
              ? 'the merchant reply record'
              : `${displayName} merchant reply`,
          readAt: this.now(),
        },
        createdAt: admitted.publishedAt,
        kind: 'template',
        templateId: 'outreach.merchant-answer/1.0.0',
        messageId: deterministicUuid(`teekirol.outreach-publication:${admitted.publicationId}`),
      }),
    );
    if (recorded === null) {
      // The transcript's own guard refused the line. Nothing was posted, so nothing is
      // claimed: the result stays on the case for a person.
      this.log(
        `coordination: publication ${admitted.publicationId} was not recorded in the transcript of case ${caseId}`,
      );
    }
    return decision;
  }

  /**
   * The guard's independent re-check of one publication already in the records.
   *
   * The engine's guard decides what becomes durable. This one decides what is shown, because a
   * stored row may have been written by an earlier revision, by a deployment where the guard
   * could not reach its ledger, or before this boundary existed. It takes the case association
   * under the case row lock, re-reads the publication the run holds now, and asks the port for
   * a decision on that exact row: its outcome, answer, attribution and reason, under the
   * ownership and automation state the lock read. Anything but an allow suppresses the result —
   * the stored row is left exactly as it is, nothing is republished and nothing is removed — so
   * there is never an unchecked copy beside a decided one.
   */
  private async decidePublication(
    caseId: string,
    publication: OutreachPublication,
  ): Promise<PublicationDecision> {
    try {
      return await this.options.store.transaction(this.companyId, async (scope) => {
        const caseState = await scope.coordination.cases.lock(this.companyId, caseId);
        if (caseState === null) {
          this.log(`coordination: case ${caseId} holds no coordination row; its result stays withheld`);
          return SUPPRESSED_PUBLICATION;
        }
        const current = await scope.coordination.publications.findForRun(
          this.companyId,
          publication.runId,
        );
        if (current === null || current.caseId !== caseId) {
          this.log(
            `coordination: publication for run ${publication.runId} is not readable under case ${caseId}; its result stays withheld`,
          );
          return SUPPRESSED_PUBLICATION;
        }
        const input = this.publicationContent(caseId, current, caseState);
        const verdict = await this.options.contentGuard.guardPublicationWithin(scope, input);
        if (verdict.kind !== 'allow') {
          this.log(
            `coordination: publication ${current.publicationId} for case ${caseId} is not shown ` +
              `(${verdict.kind}${'code' in verdict ? `:${verdict.code}` : ''})`,
          );
          return SUPPRESSED_PUBLICATION;
        }
        // The text the decision admitted is the text the transcript posts: one function
        // renders the candidate for both, so a projection can never say more than was read.
        return { publication: current, text: renderedPublicationText(input) };
      });
    } catch {
      // A guard that cannot answer is not an approval: the result is withheld, not shown. The
      // reason is a scope line, not the failure's own words, so nothing a guard says about the
      // content it refused can reach a log or a panel.
      this.log(
        `coordination: publication ${publication.publicationId} for case ${caseId} could not be decided; ` +
          `its result stays withheld`,
      );
      return SUPPRESSED_PUBLICATION;
    }
  }

  /** The exact scope and source attribution one stored result is decided on. */
  private publicationContent(
    caseId: string,
    publication: OutreachPublication,
    caseState: CoordinationCaseGateState,
  ): CoordinationPublicationContentInput {
    return {
      companyId: this.companyId,
      caseId,
      runId: publication.runId,
      resultId: publication.resultId,
      outcome: publication.outcome,
      ...(publication.evidenceId === undefined ? {} : { evidenceId: publication.evidenceId }),
      ...(publication.answer === undefined ? {} : { answer: publication.answer }),
      ...(publication.attribution === undefined ? {} : { attribution: publication.attribution }),
      reason: publication.reason ?? '',
      // The ownership the lock just read: a result an operator took over is not shown by
      // automation, exactly as at the durable boundary.
      ownedBy: caseState.ownerKind,
      automationPaused: caseState.automationPaused,
      now: this.now(),
    };
  }

  private async result(
    outcome: CoordinationOutcome,
    detail: string,
    context: VerifiedCaseContext | null,
  ): Promise<CoordinationActionResult> {
    return { outcome, detail, view: await this.view(context) };
  }
}

/** The web chat address a reply is delivered to, from the case's own participants. */
function webChatAddressOf(serviceCase: ServiceCase): { channel: 'web_chat'; address: string } | null {
  const participant = serviceCase.participants.find(
    (entry) => entry.channelAddress.channel === 'web_chat',
  );
  if (participant !== undefined) return { channel: 'web_chat', address: participant.channelAddress.address };
  const linked = serviceCase.linkedChannels.find((entry) => entry.channelAddress.channel === 'web_chat');
  if (linked !== undefined) return { channel: 'web_chat', address: linked.channelAddress.address };
  return null;
}

/**
 * True when a new inquiry may start from the inquiry this case already holds.
 *
 * A cancelled or declined question, an approval that lapsed, and a case with no inquiry are
 * all states the customer may ask again from. An open proposal, a live grant or a granted
 * question still waiting on the merchant are not: one disclosure at a time per case.
 */
export function startable(consent: OutreachConsent | null, now: string): boolean {
  if (consent === null) return true;
  if (consent.status === 'proposed') {
    const expiresAt = Date.parse(consent.terms.expiresAt);
    const atNow = Date.parse(now);
    return Number.isFinite(expiresAt) && Number.isFinite(atNow) && expiresAt <= atNow;
  }
  return consent.status !== 'active';
}

/**
 * Why operator release must wait: a send that may have left and is not settled.
 *
 * The list comes from the coordinator's case-wide query, which already excludes what cannot
 * be an effect: a prepared intent that never left, an acknowledgement, and a terminal
 * result. Nothing here re-decides that from a run status, so a cancelled run does not release
 * a case whose send may still land, and an inquiry raised again later does not hide the send
 * the earlier one left.
 */
export function outstandingBlockerFor(deliveries: readonly OutreachDelivery[]): string | null {
  const [first] = deliveries;
  if (first === undefined) return null;
  const others = deliveries.length - 1;
  return (
    `Merchant send ${first.sendKey} is ${first.state} and not resolved` +
    `${others === 0 ? '' : `, with ${others} more unresolved on this case`}. ` +
    'Reconcile the case before releasing it.'
  );
}

/**
 * The coordinator's refusal of a resume, in words an operator can act on.
 *
 * The raw reason is logged: it names internal checks. The operator is told what still holds
 * the case and what to do first, without an outcome the records do not support.
 */
export function resumeRefusalDetail(reason: string): string {
  if (reason.startsWith('send_not_delivered:')) {
    return 'There is no confirmed delivery for this inquiry. Check the outcome before deciding what to do next.';
  }
  if (reason.startsWith('not_case_owner:')) return 'The operator who owns this case can resume its inquiry.';
  if (reason.startsWith('quarantine_unresolved:')) {
    return 'A reply could not be verified for this inquiry. An adviser needs to review it.';
  }
  if (/may have been sent|reconcile/i.test(reason)) return RESUME_UNSETTLED_SEND_DETAIL;
  if (/feature flag|not enabled|policy/i.test(reason)) return RESUME_DISABLED_DETAIL;
  if (/run_not_in_review|not held for review/i.test(reason)) return RESUME_NOT_HELD_DETAIL;
  if (/run changed/i.test(reason)) {
    return 'The inquiry changed while it was being resumed. Reload the case and check its state.';
  }
  if (/review_not_resumable|not opened for a send outcome/i.test(reason)) {
    return RESUME_NOT_A_SEND_DETAIL;
  }
  if (/reply|evidence|conflict/i.test(reason)) {
    return 'The merchant reply is ambiguous, so a person has to decide it. Nothing was resumed.';
  }
  if (/consent|revoked|expired|deadline/i.test(reason)) {
    return 'The customer approval or the inquiry deadline has passed. A fresh question needs new consent.';
  }
  return `The inquiry was not resumed: ${reason}.`;
}

/** The next step an operator should take, in plain words, from the records alone. */
export function operatorNextStep(records: {
  readonly consent: OutreachConsent | null;
  readonly delivery: OutreachDelivery | null;
  readonly outstanding: readonly OutreachDelivery[];
  readonly evidence: readonly OutreachEvidence[];
  readonly publication: OutreachPublication | null;
}): string {
  const { consent, delivery, evidence, publication, outstanding } = records;
  if (publication !== null) {
    return publication.outcome === 'answered'
      ? 'The merchant answer is published in the customer chat with its source. Nothing further is pending.'
      : 'The inquiry closed without a usable answer. Confirm the customer has what they need, then release or close the case.';
  }
  if (outstanding.length > 0) {
    return 'The send may have left and is not acknowledged. Reconcile it from the transport before releasing the case.';
  }
  // A refusal the provider recorded is a terminal fact, not an unknown one: the message never
  // left and its key is spent, so nothing is waiting to be confirmed and no retry is coming.
  if (delivery !== null && delivery.state === 'failed' && delivery.providerReceiptRef !== undefined) {
    return 'The transport refused the merchant send: nothing left and the same message is never sent again. Decide the next step with the customer.';
  }
  if (evidence.some((entry) => entry.state === 'pending_acknowledgement')) {
    return 'A merchant reply is held until its send receipt is reconciled. Reconcile the send before acting on the answer.';
  }
  if (consent === null) return 'No merchant inquiry is recorded for this case.';
  if (consent.status === 'proposed') return 'The customer has not decided. Nothing has been sent.';
  if (consent.status === 'active') return 'The customer approved the question. The send is being completed.';
  if (consent.status === 'revoked' || consent.status === 'declined') {
    return 'The inquiry was cancelled before an answer. No further message will be sent.';
  }
  // A granted approval can have reached the merchant before it expired, so the operator is
  // pointed at the record instead of being told that nothing was sent.
  return 'The approval expired without a published answer. Check the case for a merchant reply, then release or close it.';
}
