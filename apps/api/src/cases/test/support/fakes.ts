import {
  CHALLENGE_REFUSE_STAGE,
  CHALLENGE_RESERVATION_IDLE_SECONDS,
  CHALLENGE_RESERVE_STAGE,
  challengeBlockReason,
  challengeDecisionId,
  challengeRefusalDecision,
  challengeRefusalOf,
  challengeReserveDecision,
  challengeResultDecision,
  challengeSubmissionRefusalDecision,
  challengeSubmissionRequestId,
  effectiveChallengePolicy,
  evaluateChallengeUse,
  resolveChallengePolicy,
  type ChallengeRefusal,
  type ChallengeResult,
  type ResolvedChallengePolicy,
} from '@teekirol/guardrails';
import {
  GUARD_DEFAULT_SETTINGS_REVISION,
  caseSchema,
  type ActionProposal,
  type Approval,
  type AuditEvent,
  type ChannelAddress,
  type Confirmation,
  type GuardDecision,
  type Handoff,
  type PolicyDecision,
  type ResourceType,
  type ServiceCase,
  type Verification,
} from '@teekirol/shared-types';

import type {
  AttemptReservation,
  AttemptSlotRecord,
  AuditRepository,
  CaseRepository,
  ChallengeLimitsReader,
  Clock,
  CompleteAttemptInput,
  CompleteAttemptResult,
  IdGenerator,
  ReserveAttemptInput,
  ReserveAttemptResult,
  ResourceLookup,
  ResourceOwnership,
  VerificationProvider,
  VerificationRecord,
  VerificationRepository,
} from '../../ports.js';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function key(companyId: string, id: string): string {
  return `${companyId}:${id}`;
}

/** Statuses after which a reserved but unanswered slot can never be applied. */
const TERMINAL_STATUSES: readonly Verification['status'][] = [
  'succeeded',
  'failed',
  'expired',
  'locked',
  'abandoned',
];

export class FakeClock implements Clock {
  constructor(private current: string) {}
  now(): string {
    return this.current;
  }
  advanceTo(at: string): void {
    this.current = at;
  }
}

export class SequentialIds implements IdGenerator {
  private readonly counters = new Map<string, number>();
  next(kind: 'verification' | 'audit' | 'correlation' | 'submission'): string {
    const next = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, next);
    const prefix = {
      verification: 'c1c1c1c1',
      audit: 'd1d1d1d1',
      correlation: 'e1e1e1e1',
      submission: 'f1f1f1f1',
    }[kind];
    return `${prefix}-0000-4000-8000-${String(next).padStart(12, '0')}`;
  }
}

export class InMemoryCaseRepository implements CaseRepository {
  private readonly cases = new Map<string, ServiceCase>();

  constructor(seed: readonly ServiceCase[] = []) {
    for (const serviceCase of seed) this.cases.set(key(serviceCase.companyId, serviceCase.caseId), clone(serviceCase));
  }

  get(companyId: string, caseId: string): ServiceCase | undefined {
    return this.cases.get(key(companyId, caseId));
  }

  async findById(companyId: string, caseId: string): Promise<ServiceCase | null> {
    return this.get(companyId, caseId) ?? null;
  }

  async insert(serviceCase: ServiceCase): Promise<ServiceCase> {
    this.cases.set(key(serviceCase.companyId, serviceCase.caseId), clone(serviceCase));
    return serviceCase;
  }

  async updateStatus(
    companyId: string,
    caseId: string,
    status: ServiceCase['status'],
    updatedAt: string,
  ): Promise<ServiceCase> {
    const current = this.get(companyId, caseId);
    if (!current) throw new Error('case not found');
    const updated = caseSchema.parse({ ...current, status, updatedAt });
    this.cases.set(key(companyId, caseId), updated);
    return updated;
  }

  async linkChannel(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly channelAddress: ChannelAddress;
    readonly verificationId: string;
    readonly linkedAt: string;
  }): Promise<ServiceCase> {
    const current = this.get(input.companyId, input.caseId);
    if (!current) throw new Error('case not found');
    const exists = current.linkedChannels.some(
      (link) =>
        link.verificationId === input.verificationId &&
        link.channelAddress.channel === input.channelAddress.channel &&
        link.channelAddress.address === input.channelAddress.address,
    );
    const updated = caseSchema.parse({
      ...current,
      updatedAt: input.linkedAt,
      linkedChannels: exists
        ? current.linkedChannels
        : [
            ...current.linkedChannels,
            {
              channelAddress: input.channelAddress,
              linkedAt: input.linkedAt,
              verificationId: input.verificationId,
            },
          ],
    });
    this.cases.set(key(input.companyId, input.caseId), updated);
    return updated;
  }

  async recordConfirmedStep(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly stepId: string;
    readonly step: ServiceCase['lastConfirmedStep']['step'];
    readonly recordedAt: string;
    readonly operationId?: string;
  }): Promise<ServiceCase> {
    const current = this.get(input.companyId, input.caseId);
    if (!current) throw new Error('case not found');
    const updated = caseSchema.parse({
      ...current,
      updatedAt: input.recordedAt,
      lastConfirmedStep: {
        stepId: input.stepId,
        step: input.step,
        recordedAt: input.recordedAt,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      },
    });
    this.cases.set(key(input.companyId, input.caseId), updated);
    return updated;
  }

  async recordProposal(_proposal: ActionProposal): Promise<ActionProposal> {
    throw new Error('identity tests do not record proposals');
  }
  async recordConfirmation(_confirmation: Confirmation): Promise<Confirmation> {
    throw new Error('identity tests do not record confirmations');
  }
  async recordDecision(_decision: PolicyDecision): Promise<PolicyDecision> {
    throw new Error('identity tests do not record decisions');
  }
  async recordApproval(_approval: Approval): Promise<Approval> {
    throw new Error('identity tests do not record approvals');
  }
  async recordHandoff(_handoff: Handoff): Promise<Handoff> {
    throw new Error('identity tests do not record handoffs');
  }
}

/** A stored reservation, including the typed outcome the fake keeps for inspection. */
export interface InMemoryAttemptReservation extends AttemptReservation {
  readonly outcome: 'pending' | 'matched' | 'mismatched' | 'unknown';
  readonly completedAt?: string;
  /** The scoped identity of the submission the slot was taken for, or `null` when it named none. */
  readonly submissionRef: string | null;
}

export interface InMemoryVerificationOptions {
  /**
   * The tenant's published challenge limits. Present, the fake reads them on every reservation —
   * as the PostgreSQL adapter does inside the reservation transaction — so a tightening applies
   * to the next attempt and a failing read refuses the attempt instead of falling back.
   */
  readonly challengeLimits?: ChallengeLimitsReader;
}

/**
 * The in-memory invariant implementation of the verification store.
 *
 * It enforces the same rules the PostgreSQL statements do: a slot is counted and numbered
 * before the caller may ask the provider, the observed count is a compare-and-swap, expiry and
 * the effective lifetime are checked at the reservation instant, an abandoned slot is recorded
 * as `unknown` rather than handed out again, and a finish never counts the slot twice. Each of
 * those checks runs in one synchronous step, so two interleaved callers cannot both spend the
 * same slot.
 *
 * It also appends the same proof-free decision evidence the ledger stores, in the same step as
 * the state it describes, so a caller-side test sees a reserve decision, a linked settlement
 * decision and — for a submission refused before a slot — a typed refusal.
 */
export class InMemoryVerificationRepository implements VerificationRepository {
  private readonly records = new Map<string, VerificationRecord>();
  private readonly reservations = new Map<string, InMemoryAttemptReservation[]>();
  private readonly decisions: GuardDecision[] = [];
  private sequence = 0;

  constructor(
    private readonly cases: InMemoryCaseRepository,
    private readonly options: InMemoryVerificationOptions = {},
  ) {}

  /** Every reservation for one verification, oldest first. Test inspection only. */
  reservationsFor(companyId: string, verificationId: string): readonly InMemoryAttemptReservation[] {
    return (this.reservations.get(key(companyId, verificationId)) ?? []).map((entry) => ({ ...entry }));
  }

  /**
   * The recorded disposition of one submission, when it has one. Test inspection only.
   *
   * Keyed the way the store keys it — tenant, challenge and the server-accepted submission
   * reference — so a test can prove that two submissions are two records and that a retry is
   * the same one.
   */
  decisionForSubmission(
    companyId: string,
    verificationId: string,
    submissionId: string,
  ): GuardDecision | undefined {
    const logicalRequestId = challengeSubmissionRequestId(companyId, verificationId, submissionId);
    const found = this.decisions.find(
      (entry) => entry.companyId === companyId && entry.logicalRequestId === logicalRequestId,
    );
    return found === undefined ? undefined : clone(found);
  }

  /**
   * The reservation one submission spent, when it spent one. Test inspection only.
   *
   * Keyed the way the store keys it — tenant, challenge and the derived submission reference — so a
   * test can prove that a repeat of a submission is the slot it already holds.
   */
  reservationForSubmission(
    companyId: string,
    verificationId: string,
    submissionId: string,
  ): InMemoryAttemptReservation | undefined {
    const submissionRef = challengeSubmissionRequestId(companyId, verificationId, submissionId);
    const found = (this.reservations.get(key(companyId, verificationId)) ?? []).find(
      (entry) => entry.submissionRef === submissionRef,
    );
    return found === undefined ? undefined : { ...found };
  }

  /** Every challenge decision for one verification, in append order. Test inspection only. */
  decisionsFor(companyId: string, verificationId: string): readonly GuardDecision[] {
    return this.decisions
      .filter((decision) => decision.companyId === companyId && decision.logicalRequestId === verificationId)
      .map((decision) => clone(decision));
  }

  private async policyFor(
    companyId: string,
    bounds: { readonly attempts: number; readonly lifetimeSeconds: number },
  ): Promise<ResolvedChallengePolicy | null> {
    const baseline = resolveChallengePolicy(bounds);
    const reader = this.options.challengeLimits;
    if (reader === undefined) return baseline;
    try {
      return effectiveChallengePolicy(baseline, await reader.read(companyId));
    } catch {
      return null;
    }
  }

  private scope(input: {
    readonly companyId: string;
    readonly verificationId: string;
    readonly caseId?: string;
    readonly attemptNumber: number;
    readonly effectiveLimit: number;
    readonly occurredAt: string;
  }) {
    return {
      companyId: input.companyId,
      verificationId: input.verificationId,
      ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
      attemptNumber: input.attemptNumber,
      effectiveLimit: input.effectiveLimit,
      settingsRevision: GUARD_DEFAULT_SETTINGS_REVISION,
      occurredAt: input.occurredAt,
    };
  }

  /** Append one decision; an equal replay at the same identity leaves the first one standing. */
  private append(decision: GuardDecision): void {
    const exists = this.decisions.some(
      (entry) => entry.companyId === decision.companyId && entry.decisionId === decision.decisionId,
    );
    if (!exists) this.decisions.push(decision);
  }

  private reservationDecisionLink(
    companyId: string,
    verificationId: string,
    attemptNumber: number,
  ): string | undefined {
    const decisionId = challengeDecisionId(companyId, verificationId, CHALLENGE_RESERVE_STAGE, attemptNumber);
    return this.decisions.some((entry) => entry.companyId === companyId && entry.decisionId === decisionId)
      ? decisionId
      : undefined;
  }

  /**
   * Record every waiting slot as unknown, with one linked settlement decision each. `before`
   * bounds it to slots old enough that no caller can still be inside the provider call.
   */
  private reconcile(input: {
    readonly companyId: string;
    readonly verificationId: string;
    readonly caseId?: string;
    readonly at: string;
    readonly before?: string;
  }): number {
    const list = this.reservations.get(key(input.companyId, input.verificationId)) ?? [];
    const settled: InMemoryAttemptReservation[] = [];
    const next = list.map((entry) => {
      if (entry.outcome !== 'pending') return entry;
      if (input.before !== undefined && Date.parse(entry.reservedAt) > Date.parse(input.before)) return entry;
      const abandoned: InMemoryAttemptReservation = { ...entry, outcome: 'unknown', completedAt: input.at };
      settled.push(abandoned);
      return abandoned;
    });
    if (settled.length === 0) return 0;
    this.reservations.set(key(input.companyId, input.verificationId), next);
    for (const entry of settled) {
      this.append(
        challengeResultDecision(
          this.scope({
            companyId: input.companyId,
            verificationId: input.verificationId,
            ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
            attemptNumber: entry.attemptNumber,
            effectiveLimit: entry.effectiveLimit,
            occurredAt: input.at,
          }),
          'unknown',
          this.reservationDecisionLink(input.companyId, input.verificationId, entry.attemptNumber),
        ),
      );
    }
    return settled.length;
  }

  /**
   * Record one refusal beside the slots it did not consume.
   *
   * The decision is numbered by the refuse stage's own sequence: the position the submission
   * would have taken for the first record, and the natural successor of the latest one after
   * that, linked to it. An exactly equal repeat appends nothing.
   */
  private appendRefusal(
    record: VerificationRecord,
    reason: ChallengeRefusal,
    attemptedAt: string,
    effectiveLimit: number,
  ): void {
    const { companyId, verificationId, caseId, attempts } = record.verification;
    const latest = this.decisions
      .filter(
        (entry) =>
          entry.companyId === companyId &&
          entry.logicalRequestId === verificationId &&
          entry.stage === CHALLENGE_REFUSE_STAGE,
      )
      .sort((left, right) => left.evaluationSequence - right.evaluationSequence)
      .at(-1);

    const refusal = (sequence: number, previousDecisionId?: string): GuardDecision =>
      challengeRefusalDecision(
        {
          companyId,
          verificationId,
          ...(caseId === undefined ? {} : { caseId }),
          sequence,
          attemptsUsed: attempts.used,
          effectiveLimit: Math.max(1, effectiveLimit),
          settingsRevision: GUARD_DEFAULT_SETTINGS_REVISION,
          occurredAt: attemptedAt,
        },
        reason,
        previousDecisionId,
      );

    if (
      latest !== undefined &&
      JSON.stringify(refusal(latest.evaluationSequence, latest.previousDecisionId)) ===
        JSON.stringify(latest)
    ) {
      return;
    }
    const sequence = latest === undefined ? attempts.used + 1 : latest.evaluationSequence + 1;
    this.append(refusal(sequence, latest?.decisionId));
  }

  async insert(record: VerificationRecord): Promise<VerificationRecord> {
    this.records.set(key(record.verification.companyId, record.verification.verificationId), clone(record));
    return clone(record);
  }

  async find(companyId: string, verificationId: string): Promise<VerificationRecord | null> {
    const record = this.records.get(key(companyId, verificationId));
    return record === undefined ? null : clone(record);
  }

  async reserveAttempt(input: ReserveAttemptInput): Promise<ReserveAttemptResult> {
    const policy = await this.policyFor(input.companyId, input.policy);
    if (policy === null) return { kind: 'settings_unavailable' };

    // Everything below is one synchronous step: the record read, the decision and the spend.
    const current = this.records.get(key(input.companyId, input.verificationId));
    if (current === undefined) return { kind: 'not_found' };
    this.reconcile({
      companyId: input.companyId,
      verificationId: input.verificationId,
      ...(current.verification.caseId === undefined ? {} : { caseId: current.verification.caseId }),
      at: input.attemptedAt,
      before: new Date(
        Date.parse(input.attemptedAt) - CHALLENGE_RESERVATION_IDLE_SECONDS * 1000,
      ).toISOString(),
    });
    const decision = evaluateChallengeUse({
      status: current.verification.status,
      issuedAt: current.verification.startedAt,
      expiresAt: current.verification.expiresAt,
      attemptsUsed: current.verification.attempts.used,
      attemptsLimit: current.verification.attempts.limit,
      now: input.attemptedAt,
      policy,
    });
    // A repeat of a submission this challenge already gave a slot to is answered from that slot:
    // no second slot, no second decision and no second provider call. The pure judgement above
    // runs first, so a replay also reports the budget in force now, even when a cap was tightened
    // or the challenge has ended since the slot was taken. The hit itself returns before any
    // refusal is appended or any slot is spent.
    const submissionRef =
      input.submissionId === undefined
        ? null
        : challengeSubmissionRequestId(input.companyId, input.verificationId, input.submissionId);
    const existing =
      submissionRef === null
        ? undefined
        : (this.reservations.get(key(input.companyId, input.verificationId)) ?? []).find(
            (entry) => entry.submissionRef === submissionRef,
          );
    if (existing !== undefined) {
      return {
        kind: 'replayed',
        record: clone(current),
        reservation: { ...existing },
        outcome: existing.outcome,
        attemptsRemaining: decision.kind === 'usable' ? decision.attemptsRemaining : 0,
      };
    }

    if (decision.kind === 'block') {
      const reason = challengeBlockReason(decision.code);
      this.appendRefusal(
        current,
        reason,
        input.attemptedAt,
        Math.min(current.verification.attempts.limit, policy.attempts),
      );
      return { kind: 'blocked', reason, record: clone(current) };
    }
    if (current.verification.attempts.used !== input.expectedAttemptsUsed) {
      return { kind: 'attempt_conflict', record: clone(current) };
    }

    const settled = this.reservations.get(key(input.companyId, input.verificationId)) ?? [];

    const attemptNumber = current.verification.attempts.used + 1;
    this.sequence += 1;
    const reservation: InMemoryAttemptReservation = {
      reservationId: `c2c2c2c2-0000-4000-8000-${String(this.sequence).padStart(12, '0')}`,
      companyId: input.companyId,
      verificationId: input.verificationId,
      attemptNumber,
      reservedAt: input.attemptedAt,
      effectiveLimit: decision.attemptsRemaining + current.verification.attempts.used,
      effectiveExpiresAt: decision.expiresAt,
      outcome: 'pending',
      submissionRef,
    };
    settled.push(reservation);
    this.reservations.set(key(input.companyId, input.verificationId), settled);

    const updated: VerificationRecord = {
      ...current,
      verification: {
        ...current.verification,
        attempts: { used: attemptNumber, limit: current.verification.attempts.limit },
      },
    };
    this.records.set(key(input.companyId, input.verificationId), updated);
    this.append(
      challengeReserveDecision(
        this.scope({
          companyId: input.companyId,
          verificationId: input.verificationId,
          ...(current.verification.caseId === undefined ? {} : { caseId: current.verification.caseId }),
          attemptNumber,
          effectiveLimit: reservation.effectiveLimit,
          occurredAt: input.attemptedAt,
        }),
      ),
    );
    return { kind: 'reserved', record: clone(updated), reservation: { ...reservation } };
  }

  async completeAttempt(input: CompleteAttemptInput): Promise<CompleteAttemptResult> {
    const current = this.records.get(key(input.companyId, input.verificationId));
    if (current === undefined) return { kind: 'not_found' };
    const list = this.reservations.get(key(input.companyId, input.verificationId)) ?? [];
    const reservation = list.find((entry) => entry.reservationId === input.reservation.reservationId);
    if (reservation === undefined || reservation.verificationId !== input.verificationId) {
      return { kind: 'stale_reservation', record: clone(current) };
    }
    if (reservation.outcome !== 'pending') {
      // This slot already carries its answer, so nothing may be applied twice and no decision is
      // appended for it a second time. That answer stands: a replay of a slot that matched or
      // mismatched is a stale reservation, whatever the challenge has done since. The one exception
      // is a slot reconciled as `unknown` when the challenge succeeded — the late answer it belongs
      // to can no longer affect the challenge — which is reported as superseded.
      if (reservation.outcome === 'unknown' && current.verification.status === 'succeeded') {
        return { kind: 'superseded', reason: 'verification_not_pending', record: clone(current) };
      }
      return { kind: 'stale_reservation', record: clone(current) };
    }

    const completed = (outcome: InMemoryAttemptReservation['outcome']): InMemoryAttemptReservation => ({
      ...reservation,
      outcome,
      completedAt: input.completedAt,
    });
    const finish = (outcome: InMemoryAttemptReservation['outcome']): void => {
      this.reservations.set(
        key(input.companyId, input.verificationId),
        list.map((entry) => (entry.reservationId === reservation.reservationId ? completed(outcome) : entry)),
      );
    };

    // The limits recorded with the reservation decide the expiry and the exhausted state: a
    // revision published after the slot was taken cannot give the slot back. The result is
    // applied only while the challenge is live at the instant the caller sampled.
    const effectiveExpiry = Math.min(
      Date.parse(current.verification.expiresAt),
      Date.parse(reservation.effectiveExpiresAt),
    );
    const live =
      current.verification.status === 'pending' && Date.parse(input.completedAt) < effectiveExpiry;
    const result: ChallengeResult = live
      ? input.outcome
      : current.verification.status !== 'pending'
        ? 'not_pending'
        : 'expired';

    finish(live ? input.outcome : 'unknown');
    this.append(
      challengeResultDecision(
        this.scope({
          companyId: input.companyId,
          verificationId: input.verificationId,
          ...(current.verification.caseId === undefined ? {} : { caseId: current.verification.caseId }),
          attemptNumber: reservation.attemptNumber,
          effectiveLimit: Math.min(current.verification.attempts.limit, reservation.effectiveLimit),
          occurredAt: input.completedAt,
        }),
        result,
        this.reservationDecisionLink(input.companyId, input.verificationId, reservation.attemptNumber),
      ),
    );

    if (!live) {
      return {
        kind: 'superseded',
        reason: current.verification.status === 'pending' ? 'verification_expired' : 'verification_not_pending',
        record: clone(current),
      };
    }

    if (input.outcome === 'unknown') {
      // Unavailable, timed out or interrupted: the slot stays spent and nothing is granted.
      return { kind: 'settled', record: clone(current) };
    }

    if (input.outcome === 'mismatched') {
      const effectiveLimit = Math.min(current.verification.attempts.limit, reservation.effectiveLimit);
      // A sibling slot that is still waiting may still answer, so reaching the reserved count
      // alone does not lock the challenge.
      const outstanding = (this.reservations.get(key(input.companyId, input.verificationId)) ?? []).some(
        (entry) => entry.outcome === 'pending',
      );
      const exhausted = current.verification.attempts.used >= effectiveLimit && !outstanding;
      const verification: Verification = {
        ...current.verification,
        status: exhausted ? 'locked' : 'pending',
        ...(exhausted
          ? { failureReason: 'attempts_exhausted' as const, completedAt: input.completedAt }
          : {}),
      };
      const updated: VerificationRecord = { ...current, verification };
      this.records.set(key(input.companyId, input.verificationId), updated);
      return { kind: 'settled', record: clone(updated) };
    }

    const granted: Verification = {
      ...current.verification,
      status: 'succeeded',
      completedAt: input.completedAt,
      // The grant keeps the deadline it was applied against, not the one stored before the
      // tenant's lifetime narrowed it, so a reader of the stored record sees the real deadline.
      expiresAt: new Date(effectiveExpiry).toISOString(),
    };
    const updated: VerificationRecord = { ...current, verification: granted };
    this.records.set(key(input.companyId, input.verificationId), updated);
    // The challenge has just succeeded, so no sibling slot it gave out can still be applied, and
    // the sibling can no longer affect the challenge: each one is reconciled here as a proof-free
    // `unknown` with exactly one linked settlement decision, keeping the slot it spent and the
    // decisions already recorded for it. Nothing about the grant changes. This fake applies the
    // steps in order and does not model a transaction, so the rollback the runtime's store gets is
    // asserted by the disposable PostgreSQL suite rather than here.
    this.reconcile({
      companyId: input.companyId,
      verificationId: input.verificationId,
      ...(granted.caseId === undefined ? {} : { caseId: granted.caseId }),
      at: input.completedAt,
    });
    const caseId = granted.caseId;
    if (
      caseId !== undefined &&
      this.cases.get(input.companyId, caseId)?.lastConfirmedStep.step === 'request_opened'
    ) {
      await this.cases.recordConfirmedStep({
        companyId: input.companyId,
        caseId,
        stepId: `identity-verified:${input.verificationId}`,
        step: 'identity_verified',
        recordedAt: input.completedAt,
      });
    }
    return { kind: 'settled', record: clone(updated) };
  }

  async transition(input: Parameters<VerificationRepository['transition']>[0]) {
    const current = this.records.get(key(input.companyId, input.verificationId));
    if (!current) return { kind: 'not_found' as const };
    if (current.verification.status !== input.expectedStatus) {
      return { kind: 'status_conflict' as const, record: clone(current) };
    }
    // A challenge is not retired while a slot it gave out may still answer.
    if (input.requireNoPendingReservations === true) {
      const waiting = (this.reservations.get(key(input.companyId, input.verificationId)) ?? []).some(
        (entry) => entry.outcome === 'pending',
      );
      if (waiting) return { kind: 'status_conflict' as const, record: clone(current) };
    }
    const updated: VerificationRecord = {
      ...current,
      verification: {
        ...current.verification,
        status: input.status,
        ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason }),
      },
    };
    this.records.set(key(input.companyId, input.verificationId), updated);
    // A challenge that has just ended cannot apply a slot that is still waiting for a result, so
    // each one is recorded conservatively: the slot stays spent, now with a typed outcome and
    // exactly one linked settlement decision.
    if (TERMINAL_STATUSES.includes(input.status)) {
      this.reconcile({
        companyId: input.companyId,
        verificationId: input.verificationId,
        ...(current.verification.caseId === undefined ? {} : { caseId: current.verification.caseId }),
        at: input.at,
      });
    }
    return { kind: 'transitioned' as const, record: clone(updated) };
  }

  /**
   * Record the refusal of one terminal submission, once.
   *
   * The identity is the tenant, the challenge and the server-accepted submission reference, so
   * two distinct submissions of the same decided challenge are two records even in one tick,
   * while an equal retry reads the disposition already stored and appends nothing.
   */
  async recordTerminalSubmission(
    input: Parameters<VerificationRepository['recordTerminalSubmission']>[0],
  ): ReturnType<VerificationRepository['recordTerminalSubmission']> {
    const logicalRequestId = challengeSubmissionRequestId(
      input.companyId,
      input.verificationId,
      input.submissionId,
    );
    const existing = this.decisions.find(
      (entry) =>
        entry.companyId === input.companyId &&
        entry.logicalRequestId === logicalRequestId &&
        entry.stage === CHALLENGE_REFUSE_STAGE,
    );
    if (existing !== undefined) {
      const recorded = challengeRefusalOf(existing);
      if (recorded === null) throw new Error('the recorded submission decision is not a refusal');
      return { kind: 'recorded', reason: recorded, replayed: true };
    }
    const current = this.records.get(key(input.companyId, input.verificationId));
    if (current === undefined) return { kind: 'not_found' };
    this.append(
      challengeSubmissionRefusalDecision(
        {
          companyId: input.companyId,
          verificationId: input.verificationId,
          ...(current.verification.caseId === undefined ? {} : { caseId: current.verification.caseId }),
          submissionId: input.submissionId,
          attemptsUsed: current.verification.attempts.used,
          effectiveLimit: Math.max(1, current.verification.attempts.limit),
          settingsRevision: GUARD_DEFAULT_SETTINGS_REVISION,
          occurredAt: input.at,
        },
        input.reason,
      ),
    );
    return { kind: 'recorded', reason: input.reason, replayed: false };
  }

  async attemptOutcomeForSubmission(input: {
    readonly companyId: string;
    readonly verificationId: string;
    readonly submissionId: string;
  }): Promise<AttemptSlotRecord | null> {
    const submissionRef = challengeSubmissionRequestId(
      input.companyId,
      input.verificationId,
      input.submissionId,
    );
    const found = (this.reservations.get(key(input.companyId, input.verificationId)) ?? []).find(
      (entry) => entry.submissionRef === submissionRef,
    );
    return found === undefined
      ? null
      : { outcome: found.outcome, effectiveLimit: found.effectiveLimit };
  }

  async listDueForExpiry(companyId: string, at: string): Promise<readonly VerificationRecord[]> {
    return [...this.records.values()].filter(
      (record) =>
        record.verification.companyId === companyId &&
        record.verification.status === 'pending' &&
        Date.parse(record.verification.expiresAt) <= Date.parse(at),
    );
  }
}

export class InMemoryResourceDirectory {
  private readonly resources = new Map<string, ResourceOwnership>();
  private readonly contacts = new Map<string, string[]>();

  setResource(ownership: ResourceOwnership): void {
    this.resources.set(
      `${ownership.companyId}:${ownership.resourceType}:${ownership.resourceId}`,
      clone(ownership),
    );
  }

  setContact(companyId: string, address: ChannelAddress, subjects: readonly string[]): void {
    this.contacts.set(`${companyId}:${address.channel}:${address.address}`, [...subjects]);
  }

  async describe(input: {
    readonly companyId: string;
    readonly resourceType: ResourceType;
    readonly resourceId: string;
  }): Promise<ResourceLookup> {
    const ownership = this.resources.get(`${input.companyId}:${input.resourceType}:${input.resourceId}`);
    return ownership === undefined ? { kind: 'not_found' } : { kind: 'found', ownership: clone(ownership) };
  }

  async subjectsForContact(input: {
    readonly companyId: string;
    readonly channelAddress: ChannelAddress;
  }): Promise<readonly string[]> {
    return this.contacts.get(
      `${input.companyId}:${input.channelAddress.channel}:${input.channelAddress.address}`,
    ) ?? [];
  }
}

export class RecordingAudit implements AuditRepository {
  readonly events: AuditEvent[] = [];

  async append(event: AuditEvent): Promise<void> {
    this.events.push(clone(event));
  }

  async listForCase(companyId: string, caseId: string): Promise<AuditEvent[]> {
    return this.events.filter((event) => event.companyId === companyId && event.caseId === caseId);
  }
}

type ScriptedCheck = 'mismatched' | 'unavailable' | 'timeout';

/**
 * A provider double for the runtime tests. It answers only the response it was told to
 * expect, records which response it received so the test can prove the answer is never
 * persisted, and can be scripted to return an unavailable or unknown outcome.
 */
export class FakeProvider implements VerificationProvider {
  readonly connectorId = 'verification-fake';
  readonly adapter = 'fixture' as const;
  readonly calls: Array<{
    readonly kind: 'start' | 'check';
    readonly verificationId: string;
    readonly deliveryAddress?: ChannelAddress;
    readonly response?: string;
  }> = [];

  private readonly expected = new Map<string, string>();
  private readonly scripted = new Map<string, ScriptedCheck[]>();

  /**
   * Awaited before the provider answers, so a test can hold one call open while another caller
   * takes its own slot. The provider is the only place a proof check can be paused.
   */
  beforeCheck?: (command: {
    readonly verificationId: string;
    readonly response: string;
    readonly attemptedAt: string;
  }) => Promise<void>;

  /** Make the next check throw, as an adapter that loses its connection would. */
  throwOnNextCheck?: Error;

  /**
   * Return a response this build never produces, as a hostile or out-of-date adapter could.
   * The runtime must treat it as an unknown outcome and copy nothing from it.
   */
  corruptNext?: unknown;

  expect(verificationId: string, response: string): void {
    this.expected.set(verificationId, response);
  }

  scriptNext(verificationId: string, outcome: ScriptedCheck): void {
    const queue = this.scripted.get(verificationId) ?? [];
    queue.push(outcome);
    this.scripted.set(verificationId, queue);
  }

  checksFor(verificationId: string): number {
    return this.calls.filter((call) => call.kind === 'check' && call.verificationId === verificationId).length;
  }

  async startChallenge(
    command: Parameters<VerificationProvider['startChallenge']>[0],
  ): ReturnType<VerificationProvider['startChallenge']> {
    this.calls.push({ kind: 'start', verificationId: command.verificationId, deliveryAddress: command.deliveryAddress });
    return {
      status: 'started',
      challengeHandle: `fake-handle:${command.verificationId}`,
      deliveryHint: 'a registered contact',
      observedAt: command.expiresAt,
    };
  }

  async checkChallenge(
    command: Parameters<VerificationProvider['checkChallenge']>[0],
  ): ReturnType<VerificationProvider['checkChallenge']> {
    this.calls.push({
      kind: 'check',
      verificationId: command.verificationId,
      response: command.response,
    });
    if (this.beforeCheck !== undefined) {
      await this.beforeCheck({
        verificationId: command.verificationId,
        response: command.response,
        attemptedAt: command.attemptedAt,
      });
    }
    if (this.throwOnNextCheck !== undefined) {
      const error = this.throwOnNextCheck;
      this.throwOnNextCheck = undefined;
      throw error;
    }
    if (this.corruptNext !== undefined) {
      const corrupted = this.corruptNext;
      this.corruptNext = undefined;
      return corrupted as Awaited<ReturnType<VerificationProvider['checkChallenge']>>;
    }
    const scripted = this.scripted.get(command.verificationId)?.shift();
    if (scripted === 'unavailable') {
      return {
        status: 'unavailable',
        observedAt: command.attemptedAt,
        error: { code: 'provider_unavailable', detail: 'scripted unavailability', retryable: true },
      };
    }
    if (scripted === 'timeout') return { status: 'unknown', reason: 'timeout', observedAt: command.attemptedAt };
    if (scripted === 'mismatched') return { status: 'mismatched', observedAt: command.attemptedAt };

    const expected = this.expected.get(command.verificationId);
    if (expected === undefined) {
      return {
        status: 'unavailable',
        observedAt: command.attemptedAt,
        error: { code: 'challenge_unknown', detail: 'no expected response configured', retryable: false },
      };
    }
    return command.response === expected
      ? { status: 'matched', observedAt: command.attemptedAt }
      : { status: 'mismatched', observedAt: command.attemptedAt };
  }
}
