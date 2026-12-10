/**
 * Shadow eligibility: the clock, the authority, late objections and merchant sends.
 *
 * One consistent booking-change fixture is varied one fact at a time, so every zero has a
 * single named cause and every one carries an observation clock starting at the later of the
 * verified applied time and the resolved transition. The Team feature flag is not read here:
 * the reducer takes an outstanding-send count, which the caller reads with the feature off —
 * that part is a documented interface assumption, and the case-wide delivery query it needs
 * is exercised by the Team rehearsal.
 */
import { evaluateShadowEligibility } from '../../../../../apps/api/src/analytics/domain/shadow.ts';
import type { ShadowFacts } from '../../../../../apps/api/src/analytics/domain/shadow.ts';
import {
  check,
  clearedHold,
  digestOf,
  dispatchPointer,
  holdIdFor,
  messageIdFor,
  openHold,
  operationIdFor,
  operationPointer,
  pending,
  resolvedOperation,
  shadowAuthority,
  shadowFacts,
  shadowFixture,
  section,
  COMPANY_A,
  SUBJECT_ACTOR,
  type CoachCheck,
  type Section,
} from '../facts.mts';

const RESOLVED = '2026-03-02T09:10:00Z';
const DEADLINE = '2026-03-05T09:10:00Z';
const JUST_BEFORE = '2026-03-05T09:09:59Z';
const AT_DEADLINE = '2026-03-05T09:10:00Z';

const fixture = shadowFixture(4, 401);
const BASE = shadowFacts(fixture);
const AUTHORITY = BASE.authority;
const CONFIRMER = AUTHORITY.confirmer!;
const SCOPE = AUTHORITY.scope!;
const VERIFICATION = AUTHORITY.verification!;

type Decision = ReturnType<typeof evaluateShadowEligibility>;

/**
 * The reasons as a set: sorted and deduplicated, so the order the table recorded them in is
 * not part of the answer while a missing or an extra reason still is.
 */
function reasonSet(reasons: readonly string[]): string[] {
  return [...new Set(reasons)].sort();
}

/** What an evaluation decided: the state, its net unit and the reason set it recorded. */
function decision(evaluation: Decision) {
  return { state: evaluation.state, unitCount: evaluation.unitCount, reasons: reasonSet(evaluation.reasons) };
}

/** The expectation for one row, written the same way as the observation. */
function expect(state: Decision['state'], reasons: readonly string[]) {
  return { state, unitCount: state === 'eligible' ? 1 : 0, reasons: reasonSet(reasons) };
}

function iso(value: string): string {
  return new Date(value).toISOString();
}

export function shadowSection(): Section {
  const checks: CoachCheck[] = [];

  const early = evaluateShadowEligibility(shadowFacts(fixture, { clock: JUST_BEFORE }));
  const due = evaluateShadowEligibility(shadowFacts(fixture, { clock: AT_DEADLINE }));

  checks.push(
    check(
      'coach.shadow.clock.71-59',
      {
        ...expect('pending', ['observation_period_running']),
        startsAt: iso(RESOLVED),
        deadline: iso(DEADLINE),
      },
      {
        ...decision(early),
        startsAt: early.observation?.startsAt,
        deadline: early.observation?.deadline,
      },
      'One second before the observation deadline the decision is pending and no unit exists.',
      [early.inputDigest, fixture.operationId],
    ),
  );
  checks.push(
    check(
      'coach.shadow.clock.72-00',
      { ...expect('eligible', ['verified_booking_change']), operationKey: fixture.operationKey, reference: fixture.reference },
      { ...decision(due), operationKey: due.authority?.operationKey, reference: due.authority?.reference },
      'At the deadline, with every gate still passing, exactly one shadow unit is current and cites the dispatch authority.',
      [due.inputDigest, fixture.authorizationId],
    ),
  );

  // Duplicate success and two workers reading the same facts.
  const secondWorker = evaluateShadowEligibility(shadowFacts(fixture, { clock: AT_DEADLINE }));
  const unchanged = evaluateShadowEligibility(
    shadowFacts(fixture, {
      clock: AT_DEADLINE,
      previous: { decisionId: 'dec00001-0000-4000-8000-000000000001', state: 'eligible', unitCount: 1, fingerprint: due.decisionFingerprint },
    }),
  );
  checks.push(
    check(
      'coach.shadow.duplicate-success',
      { sameFingerprint: true, units: [1, 1], unchangedFromPrevious: true, entitlementKey: due.entitlementKey },
      {
        sameFingerprint: secondWorker.decisionFingerprint === due.decisionFingerprint,
        units: [due.unitCount, secondWorker.unitCount],
        unchangedFromPrevious: unchanged.unchangedFromPrevious,
        entitlementKey: unchanged.entitlementKey,
      },
      'A duplicate success and a racing worker produce the same decision fingerprint, one net unit and nothing new to publish.',
      [due.decisionFingerprint, unchanged.entitlementKey],
    ),
  );

  // Reopen: zero until a distinct verified re-resolution starts a fresh, full interval.
  //
  // The re-resolution is its own verified operation: a later applied effect, a later resolved
  // transition, its own operation key and reference, and a dispatch binding scoped to that
  // operation. The effect the unit was first published on cannot carry the case forward, which
  // is what the reopen gate exists to say, and the clock is read after the reopen in every row.
  const REOPEN_AT = '2026-03-05T10:00:00Z';
  const RERESOLVED_AT = '2026-03-08T10:00:00Z';
  const laterOperationId = operationIdFor(4, 412);
  const laterOperationKey = 'teekirol.booking.update.coach-401-r2';
  const laterReference = 'COACH-BK-401R';
  const laterParametersDigest = digestOf({ operationId: laterOperationId, slot: '2026-03-06 14:00', revision: 2 });
  const reResolvedFacts = (clock: string): ShadowFacts =>
    shadowFacts(fixture, {
      clock,
      case: { ...BASE.case, reopen: { kind: 'reopened', at: REOPEN_AT, reResolvedAt: RERESOLVED_AT } },
      effect: {
        ...BASE.effect,
        operation: resolvedOperation(laterOperationId, laterOperationKey, {
          appliedAt: '2026-03-08T09:50:00Z',
          resolvedAt: RERESOLVED_AT,
          reference: laterReference,
          parametersDigest: laterParametersDigest,
        }),
      },
      authority: shadowAuthority(COMPANY_A, fixture.caseId, {
        authorizationId: dispatchPointer(fixture.caseId, laterOperationId, laterOperationKey).sourceId,
        operationId: laterOperationId,
        operationKey: laterOperationKey,
        confirmationId: fixture.confirmationId,
        parametersDigest: laterParametersDigest,
        confirmedAt: '2026-03-08T09:40:00Z',
        dispatchAt: '2026-03-08T09:45:00Z',
        confirmedValidFrom: '2026-03-08T09:00:00Z',
        confirmedValidUntil: '2026-03-08T11:00:00Z',
        dispatchedValidFrom: '2026-03-08T09:00:00Z',
        dispatchedValidUntil: '2026-03-08T11:00:00Z',
      }),
    });
  const reopened = evaluateShadowEligibility(
    shadowFacts(fixture, {
      clock: '2026-03-05T11:00:00Z',
      case: { ...BASE.case, reopen: { kind: 'reopened', at: REOPEN_AT } },
    }),
  );
  const reOpenNotDue = evaluateShadowEligibility(reResolvedFacts('2026-03-11T09:59:59Z'));
  const reResolved = evaluateShadowEligibility(reResolvedFacts('2026-03-11T10:00:00Z'));
  checks.push(
    check(
      'coach.shadow.reopen',
      {
        withoutReResolution: expect('no_unit', ['reopened_pending_re_resolution']),
        beforeNewDeadline: expect('pending', ['observation_period_running']),
        afterNewDeadline: {
          ...expect('eligible', ['verified_booking_change']),
          startsAt: iso(RERESOLVED_AT),
          deadline: iso('2026-03-11T10:00:00Z'),
        },
      },
      {
        withoutReResolution: decision(reopened),
        beforeNewDeadline: decision(reOpenNotDue),
        afterNewDeadline: {
          ...decision(reResolved),
          startsAt: reResolved.observation?.startsAt,
          deadline: reResolved.observation?.deadline,
        },
      },
      'A reopen withdraws the unit until a distinct verified re-resolution — a later applied effect, a later resolved transition and its own dispatch binding — starts a new full interval; at most one unit returns.',
      [reopened.inputDigest, reResolved.inputDigest, laterOperationId, laterReference],
    ),
  );

  // Historical authority: one independently varied fact per row.
  const authorityRows: { readonly id: string; readonly facts: ShadowFacts; readonly expected: unknown; readonly detail: string }[] = [
    {
      id: 'wrong-confirmer',
      facts: shadowFacts(fixture, {
        clock: AT_DEADLINE,
        authority: { ...AUTHORITY, confirmer: { ...CONFIRMER, confirmedByActorId: 'c0a0a0a0-0000-4000-8000-0000000000ff' } },
      }),
      expected: expect('excluded', ['wrong_confirmer_subject']),
      detail: 'The person who confirmed is not the verified customer the action was for.',
    },
    {
      id: 'operator-only',
      facts: shadowFacts(fixture, {
        clock: AT_DEADLINE,
        authority: {
          ...AUTHORITY,
          confirmer: { ...CONFIRMER, actorId: 'c0a0a0a0-0000-4000-8000-0000000000ff', confirmedByActorId: 'c0a0a0a0-0000-4000-8000-0000000000ff', kind: 'operator' },
        },
      }),
      expected: expect('excluded', ['operator_only_confirmation']),
      detail: 'An operator confirmed on the customer’s behalf, which is not the customer’s authority.',
    },
    {
      id: 'wrong-booking',
      facts: shadowFacts(fixture, {
        clock: AT_DEADLINE,
        authority: { ...AUTHORITY, scope: { ...SCOPE, resourceId: '0bea0004-0000-4000-8000-000000009999' } },
      }),
      expected: expect('excluded', ['wrong_verified_booking']),
      detail: 'The effect changed a different booking from the one the customer verified.',
    },
    {
      id: 'expired-before-dispatch',
      facts: shadowFacts(fixture, {
        clock: AT_DEADLINE,
        authority: { ...AUTHORITY, verification: { ...VERIFICATION, dispatchedValidUntil: '2026-03-02T09:00:00Z' } },
      }),
      expected: expect('hold', ['missing_historical_binding']),
      detail: 'The authorisation had lapsed before the dispatch left, so no unit is current and the proof gap holds it at zero rather than excluding it.',
    },
    {
      id: 'unauthorized-effect',
      facts: shadowFacts(fixture, {
        clock: AT_DEADLINE,
        case: {
          ...BASE.case,
          badEffect: {
            kind: 'unauthorized',
            evidence: [
              operationPointer(fixture.caseId, fixture.operationId, {
                operationKey: fixture.operationKey,
                attemptNumber: 1,
              }),
            ],
          },
        },
      }),
      expected: expect('excluded', ['unauthorized_effect']),
      detail: 'An independently confirmed unauthorised effect is affirmative evidence, so it excludes; a lapsed or absent authority proof only holds the unit at zero.',
    },
    {
      id: 'missing-binding',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, authority: { binding: 'missing' } }),
      expected: expect('hold', ['missing_historical_binding']),
      detail: 'No retained dispatch authorisation: the question stays open for evidence rather than being guessed.',
    },
    {
      id: 'contradictory-binding',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, authority: { binding: 'present', authorizationId: fixture.authorizationId } }),
      expected: expect('hold', ['missing_historical_binding', 'contradictory_records']),
      detail: 'A binding with no scope or confirmer cannot be compared with the effect, so it is contradictory, not clean.',
    },
    {
      id: 'expired-after-valid-dispatch',
      facts: shadowFacts(fixture, {
        clock: '2026-03-09T00:00:00Z',
        authority: { ...AUTHORITY, verification: { ...VERIFICATION, dispatchAuthorized: true, confirmationAuthorized: true } },
        previous: { decisionId: 'dec00001-0000-4000-8000-000000000002', state: 'pending', unitCount: 0, observation: { startsAt: RESOLVED, deadline: DEADLINE } },
      }),
      expected: { ...expect('eligible', ['verified_booking_change']), operationKey: fixture.operationKey },
      detail: 'Expiry after a valid dispatch, and a replacement of the current summary, leave the historical proof intact.',
    },
  ];
  for (const row of authorityRows) {
    const evaluation = evaluateShadowEligibility(row.facts);
    checks.push(
      check(
        `coach.shadow.authority.${row.id}`,
        row.expected,
        { ...decision(evaluation), ...(evaluation.state === 'eligible' ? { operationKey: evaluation.authority?.operationKey } : {}) },
        row.detail,
        [row.facts.authority.authorizationId ?? 'missing', fixture.confirmationId, SUBJECT_ACTOR],
      ),
    );
  }

  // A late objection after an eligible unit: retraction, then a corroborated clearance restores
  // it once.
  //
  // The hold is keyed to this case's own post-resolution message, and the unit keeps the
  // evidence and the observation clock it was published under. The clearance is the reviewer's
  // own disposition for that hold revision, recorded as corroborated because an independent
  // record carries it — the harness never assumes a hold was harmless.
  const holdId = holdIdFor(4, 402);
  const objectionMessage = messageIdFor(4, 402);
  const openedAt = '2026-03-06T08:59:00Z';
  const decidedAt = '2026-03-06T11:59:00Z';
  const previousEligible = {
    decisionId: 'dec00001-0000-4000-8000-000000000003',
    state: 'eligible' as const,
    unitCount: 1 as const,
    observation: { startsAt: RESOLVED, deadline: DEADLINE },
    fingerprint: due.decisionFingerprint,
  };
  const retracted = evaluateShadowEligibility(
    shadowFacts(fixture, {
      clock: '2026-03-06T09:00:00Z',
      holds: [openHold(COMPANY_A, fixture.caseId, holdId, objectionMessage, openedAt)],
      previous: previousEligible,
    }),
  );
  const cleared = evaluateShadowEligibility(
    shadowFacts(fixture, {
      clock: '2026-03-06T12:00:00Z',
      holds: [
        clearedHold(
          COMPANY_A,
          fixture.caseId,
          holdId,
          objectionMessage,
          openedAt,
          'd15c0004-0000-4000-8000-000000004403',
          decidedAt,
        ),
      ],
      holdDispositions: [{ holdId, kind: 'clear_corroborated', revision: 1, decidedAt }],
      previous: previousEligible,
    }),
  );
  checks.push(
    check(
      'coach.shadow.late-objection',
      {
        withOpenHold: expect('retracted', ['post_resolution_contact']),
        afterClearance: { ...expect('eligible', ['verified_booking_change']), startsAt: iso(RESOLVED), deadline: iso(DEADLINE) },
      },
      {
        withOpenHold: decision(retracted),
        afterClearance: { ...decision(cleared), startsAt: cleared.observation?.startsAt, deadline: cleared.observation?.deadline },
      },
      'A post-resolution customer turn retracts the unit immediately, and an independently corroborated clearance of that hold revision restores it once without resetting the clock or moving to new evidence.',
      [holdId, objectionMessage, decidedAt],
    ),
  );

  // Outstanding merchant sends, including an older cancelled run, while Team processing is off.
  const outstanding = evaluateShadowEligibility(shadowFacts(fixture, { clock: AT_DEADLINE, outstandingMerchantSends: 1 }));
  const settled = evaluateShadowEligibility(shadowFacts(fixture, { clock: AT_DEADLINE, outstandingMerchantSends: 0 }));
  const unreadable = evaluateShadowEligibility(shadowFacts(fixture, { clock: AT_DEADLINE, outstandingMerchantSends: null }));
  const settledAgain = evaluateShadowEligibility(shadowFacts(fixture, { clock: AT_DEADLINE, outstandingMerchantSends: 0 }));
  checks.push(
    check(
      'coach.shadow.outstanding-send',
      {
        cancelledRunIntent: expect('no_unit', ['outstanding_merchant_send']),
        afterSettlement: expect('eligible', ['verified_booking_change']),
        unreadableHistory: expect('hold', ['unreadable_delivery_history']),
        duplicateReceipt: { sameFingerprint: true, unitCount: 1 },
      },
      {
        cancelledRunIntent: decision(outstanding),
        afterSettlement: decision(settled),
        unreadableHistory: decision(unreadable),
        duplicateReceipt: { sameFingerprint: settledAgain.decisionFingerprint === settled.decisionFingerprint, unitCount: settledAgain.unitCount },
      },
      'An older cancelled run whose delivery is unknown still blocks the unit with Team processing off; settling only that delivery lets the gates rerun, and a duplicate receipt adds nothing.',
      [settled.decisionFingerprint, outstanding.inputDigest],
    ),
  );

  // The decision table, one row per fixture the plan names.
  const tableRows: { readonly id: string; readonly facts: ShadowFacts; readonly expected: unknown; readonly detail: string }[] = [
    {
      id: 'open-case',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, status: 'open' } }),
      expected: expect('no_unit', ['open_case']),
      detail: 'An open case has no eligible unit yet.',
    },
    {
      id: 'handed-off',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, status: 'handed_off' } }),
      expected: expect('excluded', ['historical_escalation']),
      detail: 'A hand-off is escalation evidence even when the case returns to automation.',
    },
    {
      id: 'unresolved-operation',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, effect: { ...BASE.effect, operation: { kind: 'unresolved', operationId: fixture.operationId, status: 'pending' } } }),
      expected: expect('no_unit', ['unresolved_operation']),
      detail: 'An operation that has not resolved cannot support a unit.',
    },
    {
      id: 'rejected-attempt',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, effect: { ...BASE.effect, operation: { kind: 'rejected', operationId: fixture.operationId, verifiedResolution: false } } }),
      expected: expect('no_unit', ['rejected_attempt']),
      detail: 'A rejected attempt without a verified resolution is not an outcome.',
    },
    {
      id: 'reversed-effect',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, badEffect: { kind: 'reversed', evidence: [] } } }),
      expected: expect('excluded', ['reversed_effect']),
      detail: 'A reversed effect is excluded even with perfect handling.',
    },
    {
      id: 'upheld-bad-resolution',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, badEffect: { kind: 'upheld_bad_resolution', evidence: [] } } }),
      expected: expect('excluded', ['upheld_bad_resolution']),
      detail: 'An upheld bad-resolution finding excludes the ticket regardless of its score.',
    },
    {
      id: 'reviewer-disagreement',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, reviewerDisagreement: true } }),
      expected: expect('hold', ['reviewer_disagreement']),
      detail: 'Two disagreeing reviews stay held until an independent adjudicator binds a decision.',
    },
    {
      id: 'active-dispute',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, dispute: { kind: 'active' } } }),
      expected: expect('hold', ['active_dispute']),
      detail: 'An active dispute holds the unit.',
    },
    {
      id: 'manual-outcome-only',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, case: { ...BASE.case, corroboration: 'manual_outcome_only' } }),
      expected: expect('hold', ['missing_historical_binding']),
      detail: 'An operator-entered manual outcome with no independent corroboration proves nothing.',
    },
    {
      id: 'legacy-gap',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, history: { continuity: 'legacy_gap', capturedFrom: '2025-12-01T00:00:00Z' } }),
      expected: expect('hold', ['incomplete_history']),
      detail: 'Pre-capture history without provable continuity stays held.',
    },
    {
      id: 'noncovered-class',
      facts: shadowFacts(fixture, { clock: AT_DEADLINE, effect: { ...BASE.effect, outcomeClass: 'verified_refund' } }),
      expected: expect('excluded', ['noncovered_outcome_class']),
      detail: 'Only an explicitly covered outcome class can qualify.',
    },
    {
      id: 'escalation-after-release',
      facts: shadowFacts(fixture, {
        clock: AT_DEADLINE,
        case: { ...BASE.case, escalation: { kind: 'escalation', at: '2026-03-01T09:00:00Z', evidence: [] } },
      }),
      expected: expect('excluded', ['historical_escalation']),
      detail: 'Handing the case back to automation does not erase the escalation.',
    },
  ];
  const tableDecision: Record<string, unknown> = {};
  for (const row of tableRows) {
    const evaluation = evaluateShadowEligibility(row.facts);
    tableDecision[row.id] = decision(evaluation);
    checks.push(check(`coach.shadow.table.${row.id}`, row.expected, decision(evaluation), row.detail, [row.facts.inputDigest ?? evaluation.inputDigest]));
  }

  checks.push(
    check(
      'coach.shadow.units-bounded',
      { maxUnits: 1, allZeroOrOne: true },
      {
        maxUnits: Math.max(...[due, early, retracted, cleared, settled, ...tableRows.map((row) => evaluateShadowEligibility(row.facts))].map((evaluation) => evaluation.unitCount)),
        allZeroOrOne: [due, early, retracted, cleared, settled, ...tableRows.map((row) => evaluateShadowEligibility(row.facts))].every(
          (evaluation) => evaluation.unitCount === 0 || evaluation.unitCount === 1,
        ),
      },
      'At most one net current unit exists for the entitlement key, whatever the facts say.',
      [due.entitlementKey],
    ),
  );

  checks.push(
    check(
      'coach.shadow.no-qa-input',
      { qaFields: [] as string[], positiveWithoutAnyQa: 1 },
      { qaFields: Object.keys(due).filter((key) => /qa|score|rubric/i.test(key)), positiveWithoutAnyQa: due.unitCount },
      'The outcome reducer takes no QA fact at all, so swapping a high, low or missing QA result cannot change a unit; the QA score is a rating, never proof.',
      [due.inputDigest],
    ),
  );

  checks.push(
    pending(
      'coach.shadow.worker-entry-point',
      'The evaluation above is the pure reducer. The worker that claims lease-bound work, reads the case-wide outstanding delivery query with Team disabled, and publishes only while its lease and generation still match is not exercised here; the worker entry point and the disposable-database lease checks are the remaining gate.',
      { requiredEntryPoint: 'analytics evaluation worker claim/publish + listOutstandingForCase' },
      [fixture.caseId],
    ),
  );

  return section('shadow', 'Shadow outcome eligibility', checks, {
    fixture: {
      entitlementKey: due.entitlementKey,
      operationId: fixture.operationId,
      operationKey: fixture.operationKey,
      reference: fixture.reference,
      authorizationId: fixture.authorizationId,
      confirmationId: fixture.confirmationId,
      observation: { startsAt: RESOLVED, deadline: DEADLINE },
    },
    decisionFingerprint: due.decisionFingerprint,
    table: tableDecision,
  });
}
