import {
  buildConciergeReply,
  deterministicUuid,
  deriveCoordinationView,
  type CoordinationOutcome,
  type CoordinationView,
} from '@teekirol/integrations';
import type {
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
import type { CoordinationCoordinator, MaintenanceReport } from '@teekirol/workflow-engine/coordination';

import type { ConciergeConfig } from '../concierge/config.js';
import type { CoordinationOperatorView, VerifiedCaseContext } from './ports.js';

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
  /** The versioned fixture directory release the proposal names. */
  readonly directory: OutreachDirectoryPort;
  /** The company-scoped case read: ownership, status and participants. */
  readonly cases: { readCase(companyId: string, caseId: string): Promise<ServiceCase | null> };
  /** Appends the customer-visible answer to the case transcript; idempotent by message id. */
  readonly publishMessage: (message: ReturnType<typeof buildConciergeReply>) => Promise<void>;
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
 * The merchant send a case still holds unresolved, read from the coordination records.
 *
 * Releasing a case returns it to automation, and a claim fences future sends but cannot
 * recall one that may already have left. This reads the rows themselves, so a deployment
 * whose team keys are missing or whose team flow is switched off is held to the same rule as
 * one that has them: no coordinator is not evidence that nothing was sent.
 *
 * Callers pass the transaction scope they are already in, so the check runs under the
 * ServiceCase lock the coordination writers take rather than beside it.
 */
export async function merchantEffectBlocker(input: {
  readonly companyId: string;
  readonly caseId: string;
  readonly now: string;
  readonly coordination: CoordinationScope['coordination'];
}): Promise<string | null> {
  // Every delivery this case left unresolved, whichever run recorded it: a send that may have
  // left and is not acknowledged is an effect release must wait for.
  const unresolved = await input.coordination.deliveries.listUnresolved(input.companyId, input.now, 200);
  for (const delivery of unresolved) {
    if (delivery.caseId !== input.caseId) continue;
    const run = await input.coordination.runs.findById(input.companyId, delivery.runId);
    const blocker = releaseBlockerFor(delivery, run);
    if (blocker !== null) return blocker;
  }
  // The latest run's delivery separately: a live lease hides an in-flight send from the
  // unresolved list, and that is exactly the send release must not race.
  const run = await input.coordination.runs.findLatestForCase(input.companyId, input.caseId);
  if (run === null) return null;
  const delivery = await input.coordination.deliveries.findForRun(input.companyId, run.runId);
  return releaseBlockerFor(delivery, run);
}

interface CaseRecords {
  readonly consent: OutreachConsent | null;
  readonly run: CoordinationRun | null;
  readonly delivery: OutreachDelivery | null;
  readonly evidence: readonly OutreachEvidence[];
  readonly publication: OutreachPublication | null;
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
  return { outcome: 'blocked', detail: 'We could not start that question. Nothing was sent.' };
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
    const answeredEvidence = this.answeredEvidence(records);

    // Repair the transcript projection if a publication happened while this process was
    // down. It is keyed by the publication id, so a repeat writes nothing.
    await this.projectResults(caseId, records);

    return deriveCoordinationView({
      now,
      available:
        this.enabled &&
        !terminal &&
        !operatorOwnsCase &&
        records.publication === null &&
        startable(records.consent, now),
      consent: records.consent,
      recipient: await this.entry(),
      operatorOwnsCase: operatorOwnsCase || terminal,
      ...(projection === undefined ? {} : { projection }),
      ...(records.delivery?.acknowledgedAt === undefined
        ? {}
        : { sentAt: records.delivery.acknowledgedAt }),
      ...(answeredEvidence === null ? {} : { answeredAt: answeredEvidence.receivedAt }),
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

    const before = (await this.read(context.caseId)).consent;
    const outcome = await this.coordinator().propose({
      companyId: this.companyId,
      caseId: context.caseId,
      actorId: context.actorId,
      sessionBinding: context.sessionBinding,
      verificationId: context.verificationId,
      // The initiating request. A repeat of the same customer request resolves to the
      // stored proposal instead of opening a second one.
      requestId: requestId ?? `inquiry:${context.caseId}`,
      merchantRef: fixture.merchantRef,
    });
    if (outcome.kind === 'refused') {
      this.log(`coordination: propose refused for case ${context.caseId}: ${outcome.reason}`);
      const copy = refusalCopy(outcome.reason);
      return this.result(copy.outcome, copy.detail, context);
    }

    const already = before !== null && before.proposalId === outcome.proposalId;
    return this.result(
      already ? 'already_recorded' : 'recorded',
      already
        ? before?.status === 'active'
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
    return this.result('recorded', 'Nothing was sent. You can ask again at any time.', context);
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

    return {
      state: projection?.caseState ?? 'pending',
      source: SOURCE_SENTENCE,
      merchantDisplayName: records.consent?.terms.merchantDisplayName ?? null,
      question: records.consent?.terms.question ?? null,
      consentStatus: records.consent?.status ?? null,
      consentExpiresAt: records.consent?.terms.expiresAt ?? null,
      consentedAt: records.consent?.consentedAt ?? null,
      pendingEffect: projection?.pendingEffect ?? false,
      deliveryState: records.delivery?.state ?? null,
      publication: records.publication?.outcome ?? null,
      answer: evidence?.answer ?? null,
      evidenceState: evidence?.state ?? null,
      nextStep: operatorNextStep(records),
      canCancel:
        records.consent !== null &&
        (records.consent.status === 'proposed' || records.consent.status === 'active') &&
        records.publication === null,
      canReconcile:
        records.delivery !== null &&
        (records.delivery.state === 'unknown' ||
          records.delivery.state === 'review' ||
          (records.delivery.state === 'in_flight' &&
            (records.delivery.claimExpiresAt === undefined ||
              Date.parse(records.delivery.claimExpiresAt) <= Date.parse(this.now())))),
      releaseBlockedReason: releaseBlockerFor(records.delivery, records.run),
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
   * Resolve an ambiguous send from the transport's own record.
   *
   * The sweep in the coordinator is the only reconciler: it looks the original key up and
   * decides from the transport's answer. This method runs one pass for the company and
   * returns what the records now say — it never infers delivery from a timeout.
   */
  async operatorReconcile(input: {
    readonly caseId: string;
    readonly actorId: string;
  }): Promise<CoordinationOperatorView | null> {
    const run = (await this.read(input.caseId)).run;
    if (run !== null) {
      await this.coordinator().maintenance(this.companyId);
      this.log(`coordination: operator ${input.actorId} ran reconciliation for case ${input.caseId}`);
    }
    return this.operatorView(input.caseId);
  }

  /** Non-null when a send may be in flight or unresolved: operator release must wait. */
  async releaseBlocker(caseId: string): Promise<string | null> {
    return this.options.store.transaction(this.companyId, (scope) =>
      merchantEffectBlocker({
        companyId: this.companyId,
        caseId,
        now: this.now(),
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
      const run = await scope.coordination.runs.findLatestForCase(this.companyId, caseId);
      if (run === null) {
        return { consent, run: null, delivery: null, evidence: [], publication: null };
      }
      const delivery = await scope.coordination.deliveries.findForRun(this.companyId, run.runId);
      const evidence = await scope.coordination.evidence.listForRun(this.companyId, run.runId);
      const publication = await scope.coordination.publications.findForRun(this.companyId, run.runId);
      return { consent, run, delivery, evidence, publication };
    });
  }

  private async findConsent(proposalId: string): Promise<OutreachConsent | null> {
    return this.options.store.transaction(this.companyId, (scope) =>
      scope.coordination.consents.findByProposal(this.companyId, proposalId),
    );
  }

  private answeredEvidence(records: CaseRecords): OutreachEvidence | null {
    const publication = records.publication;
    if (publication !== null && publication.evidenceId !== undefined) {
      const attributed = records.evidence.find((row) => row.evidenceId === publication.evidenceId);
      if (attributed !== undefined) return attributed;
    }
    return records.evidence.find((row) => row.state === 'accepted') ?? null;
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
   * Project a published result into the case transcript, once.
   *
   * The publication is the record; the transcript line is its presentation. The message id
   * is derived from the publication id, so the write is idempotent and a retried join, a
   * restart or a panel refresh cannot post the answer twice.
   */
  private async projectResults(caseId: string, records: CaseRecords): Promise<void> {
    const publication = records.publication;
    if (publication === null) return;
    const serviceCase = await this.options.cases.readCase(this.companyId, caseId);
    if (serviceCase === null) return;
    if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') return;

    const address = webChatAddressOf(serviceCase);
    if (address === null) {
      this.log(`coordination: case ${caseId} has no web chat address; the result stays on the case`);
      return;
    }

    const displayName =
      publication.attribution?.displayName ??
      records.consent?.terms.merchantDisplayName ??
      'the merchant';
    const text =
      publication.outcome === 'answered' && publication.answer !== undefined
        ? `I asked ${displayName} whether they offer step-free entry. ${ANSWER_TEXT[publication.answer]}`
        : publication.reason ??
          `I could not get a clear answer from ${displayName}. An adviser will follow up.`;

    await this.options.publishMessage(
      buildConciergeReply({
        companyId: this.companyId,
        caseId,
        to: address,
        text,
        claim: {
          kind: 'answer_from_record',
          sourceRecord:
            publication.attribution === undefined
              ? 'the merchant reply record'
              : `${displayName} merchant reply`,
          readAt: this.now(),
        },
        createdAt: publication.publishedAt,
        kind: 'template',
        templateId: 'outreach.merchant-answer/1.0.0',
        messageId: deterministicUuid(`teekirol.outreach-publication:${publication.publicationId}`),
      }),
    );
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
 * Why operator release must wait: a send that may have left and is not acknowledged.
 *
 * Release returns the case to automation, so it must not start while an effect could still
 * land. This mirrors the coordinator's own rule and is read-only; the coordinator remains
 * the only component that decides or reconciles an outcome.
 */
export function releaseBlockerFor(
  delivery: OutreachDelivery | null,
  run: { readonly status: string } | null,
): string | null {
  if (delivery === null) return null;
  if (delivery.state === 'accepted') return null;
  if (delivery.state === 'failed' || delivery.state === 'cancelled') return null;
  if (run !== null && run.status === 'cancelled') return null;
  return `Merchant send ${delivery.sendKey} is ${delivery.state} and not resolved. Reconcile it before releasing the case.`;
}

/** The next step an operator should take, in plain words, from the records alone. */
export function operatorNextStep(records: {
  readonly consent: OutreachConsent | null;
  readonly delivery: OutreachDelivery | null;
  readonly evidence: readonly OutreachEvidence[];
  readonly publication: OutreachPublication | null;
}): string {
  const { consent, delivery, evidence, publication } = records;
  if (publication !== null) {
    return publication.outcome === 'answered'
      ? 'The merchant answer is published in the customer chat with its source. Nothing further is pending.'
      : 'The inquiry closed without a usable answer. Confirm the customer has what they need, then release or close the case.';
  }
  if (delivery !== null && (delivery.state === 'in_flight' || delivery.state === 'unknown' || delivery.state === 'review')) {
    return 'The send may have left and is not acknowledged. Reconcile it from the transport before releasing the case.';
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
  return 'The approval expired before it was used. Nothing was sent.';
}
