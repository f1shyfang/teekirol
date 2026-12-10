/**
 * Source scope, retention and the assertions that still need a normal entry point.
 *
 * The pure reducers already refuse a citation that belongs to another case or tenant, and a
 * provisional subject may cite only its own message. What the domain cannot show is the
 * inventory, the retention sweep and the lease that decide whether a queued job may publish —
 * those live in the storage and worker layer. They are recorded here as pending checks with
 * the approved counts, so the numbers are in the report even while the entry point is not.
 */
import { evidenceScopeIssues } from '../../../../../packages/shared-types/src/analytics.ts';
import { evaluateRubric } from '../../../../../apps/api/src/analytics/domain/rubric.ts';
import { evaluateShadowEligibility } from '../../../../../apps/api/src/analytics/domain/shadow.ts';
import {
  caseIdFor,
  caseSubject,
  check,
  messageIdFor,
  messagePointer,
  operationIdFor,
  operationPointer,
  pending,
  rubricFor,
  rubricInput,
  rubricTurn,
  section,
  shadowFixture,
  shadowFacts,
  turn,
  COMPANY_A,
  COMPANY_B,
  type CoachCheck,
  type Section,
} from '../facts.mts';

export function scopeSection(): Section {
  const checks: CoachCheck[] = [];
  const caseId = caseIdFor(5, 501);
  const otherCase = caseIdFor(5, 502);
  const messageId = messageIdFor(5, 501);
  const operationId = operationIdFor(5, 501);
  const rubric = rubricFor(COMPANY_A, { outcomeWeight: 2, clarityWeight: 1 });

  const turnFacts = [
    rubricTurn(
      turn(messageId, 1, '2026-03-02T09:00:00Z', 'customer', 'Move my booking to Friday 14:00.'),
      'inbound',
      {},
      { reply: messagePointer(caseId, messageId, 'Move my booking to Friday 14:00.') },
    ),
  ];

  // A citation of a row on a different case is refused before any finding exists.
  let foreignCaseRefusal = 'no error';
  try {
    evaluateRubric(
      rubricInput({
        companyId: COMPANY_A,
        caseId,
        rubric,
        asOf: '2026-03-05T12:00:00Z',
        turns: [
          {
            ...turnFacts[0],
            evidence: {
              reply: messagePointer(otherCase, messageId, 'A message on another case.'),
              operation: operationPointer(caseId, operationId, { operationKey: 'teekirol.booking.update.scope' }),
            },
          },
        ],
      }),
    );
  } catch (error) {
    foreignCaseRefusal = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      'coach.scope.foreign-case-evidence',
      { refused: true, namesTheBoundCase: true },
      { refused: foreignCaseRefusal !== 'no error', namesTheBoundCase: foreignCaseRefusal.includes(caseId) },
      'Evidence bound to another case cannot be cited for this one, so a mis-scoped citation cannot be published.',
      [caseId, otherCase],
    ),
  );

  let foreignTenantRefusal = 'no error';
  try {
    evaluateRubric(
      rubricInput({
        companyId: COMPANY_A,
        caseId,
        rubric: rubricFor(COMPANY_B, { outcomeWeight: 1, clarityWeight: 2 }),
        asOf: '2026-03-05T12:00:00Z',
        turns: turnFacts,
      }),
    );
  } catch (error) {
    foreignTenantRefusal = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      'coach.scope.foreign-tenant-rubric',
      { refused: true, namesTheOtherCompany: true },
      { refused: foreignTenantRefusal !== 'no error', namesTheOtherCompany: foreignTenantRefusal.includes('another company') },
      'There is no implicit fallback to another company’s rubric; grading under the wrong tenant is refused.',
      [COMPANY_A, COMPANY_B],
    ),
  );

  // A provisional identity may cite only its own message, never case evidence.
  const provisional = { kind: 'provisional' as const, companyId: COMPANY_A, messageId };
  const provisionalOwnRow = evidenceScopeIssues(
    { source: 'case_message', sourceId: messageId, sourceVersion: 'v1', messageId, span: { start: 0, end: 4, unit: 'utf16' } },
    provisional,
    COMPANY_A,
  );
  const provisionalCaseRow = evidenceScopeIssues(
    { source: 'case_message', sourceId: messageId, sourceVersion: 'v1', caseId, messageId, span: { start: 0, end: 4, unit: 'utf16' } },
    provisional,
    COMPANY_A,
  );
  const provisionalOtherMessage = evidenceScopeIssues(
    {
      source: 'case_message',
      sourceId: messageIdFor(5, 502),
      sourceVersion: 'v1',
      messageId: messageIdFor(5, 502),
      span: { start: 0, end: 4, unit: 'utf16' },
    },
    provisional,
    COMPANY_A,
  );
  checks.push(
    check(
      'coach.scope.provisional',
      { ownMessageIssues: 0, caseEvidenceIssues: 1, otherMessageIssues: 1 },
      {
        ownMessageIssues: provisionalOwnRow.length,
        caseEvidenceIssues: provisionalCaseRow.length,
        otherMessageIssues: provisionalOtherMessage.length,
      },
      'While a message is unlinked it may cite only itself; case evidence is withheld until the attachment retires the provisional identity.',
      [messageId],
    ),
  );

  // Retention: an expired source cannot support a unit, and a current one is withdrawn.
  const fixture = shadowFixture(5, 503);
  const expired = evaluateShadowEligibility(
    shadowFacts(fixture, {
      clock: '2026-03-05T09:10:00Z',
      case: { ...shadowFacts(fixture).case, sourceExpired: true },
    }),
  );
  const withdrawnForExpiry = evaluateShadowEligibility(
    shadowFacts(fixture, {
      clock: '2026-03-05T09:10:00Z',
      case: { ...shadowFacts(fixture).case, sourceExpired: true },
      previous: {
        decisionId: 'dec00001-0000-4000-8000-000000000004',
        state: 'eligible',
        unitCount: 1,
        observation: { startsAt: '2026-03-02T09:10:00Z', deadline: '2026-03-05T09:10:00Z' },
      },
    }),
  );
  const current = evaluateShadowEligibility(shadowFacts(fixture, { clock: '2026-03-05T09:10:00Z' }));
  checks.push(
    check(
      'coach.scope.retention',
      {
        expiredWithoutUnit: { state: 'hold', unitCount: 0, reasons: ['incomplete_history'] },
        expiredAfterUnit: { state: 'retracted', unitCount: 0, reasons: ['evidence_expired'] },
        current: { state: 'eligible', unitCount: 1 },
      },
      {
        expiredWithoutUnit: { state: expired.state, unitCount: expired.unitCount, reasons: [...expired.reasons] },
        expiredAfterUnit: { state: withdrawnForExpiry.state, unitCount: withdrawnForExpiry.unitCount, reasons: [...withdrawnForExpiry.reasons] },
        current: { state: current.state, unitCount: current.unitCount },
      },
      'A source that is no longer retainable cannot support a unit, and an existing unit is withdrawn with its reason preserved.',
      [fixture.caseId, expired.inputDigest],
    ),
  );

  // A provisional subject is graded against its own evidence under the tenant definition.
  const provisionalRubric = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId,
      rubric,
      asOf: '2026-03-05T12:00:00Z',
      turns: turnFacts,
    }),
  );
  checks.push(
    check(
      'coach.scope.definition-source',
      { rubricCompany: provisionalRubric.companyId, subjectCompany: COMPANY_A, findings: 2 },
      { rubricCompany: provisionalRubric.companyId, subjectCompany: caseSubject(COMPANY_A, caseId).companyId, findings: provisionalRubric.findings.length },
      'The rubric is selected by tenant and pinned on the result, so a report can name the definition it used.',
      [provisionalRubric.rubricDigest],
    ),
  );

  // Remaining assertions, recorded with the approved counts.
  checks.push(
    pending(
      'coach.coverage.redrive',
      'The coverage cohort and its redrive need the inventory query and the dirty-work queue: tenant A holds ten linked cases across all five channels (3 AI-only, 2 human-only, 3 mixed, 2 unknown, including open, handed-off, legacy and message-free cases) and two unlinked inbound items. Before redrive the approved counts are 6 scored, 2 pending and 2 unscored; after attaching one message and replaying its delivery twice the case cohort is ten with one provisional item and one revised case result.',
      {
        cases: 10,
        aiOnly: 3,
        humanOnly: 2,
        mixed: 3,
        unknown: 2,
        provisional: 2,
        beforeRedrive: { scored: 6, pending: 2, unscored: 2, combinedScoredOf: '6/12', caseCoverageOf: '6/10' },
        afterAttachment: { cases: 10, provisional: 1, revisedResults: 1, topicInventory: 10, billingInventory: 10 },
      },
      [caseIdFor(1, 1), messageIdFor(1, 1)],
    ),
  );
  checks.push(
    pending(
      'coach.lease.stale-worker',
      'Publication rights under a lease and a source generation are enforced by the claim/publish store, which this suite does not drive yet. A stale worker that lost its lease, a generation mismatch after a late attachment, and the 1/2/4 minute retry ladder followed by exhausted work all need that entry point.',
      { requiredEntryPoint: 'analytics evaluation store claim/lease/publish + retry ladder', retryDelaysMs: [60_000, 120_000, 240_000] },
      [caseIdFor(1, 2)],
    ),
  );
  checks.push(
    pending(
      'coach.retention.sweep',
      'Retention expiry, cache invalidation and the tombstone window are storage behaviour. With fixture retention set to seven days the approved assertion is that advancing across expiry removes drill-down, cached excerpts and linked proposal evidence, updates the current QA and eligibility result, and lets a pre-delete lease publish nothing; a fresh scan must regenerate nothing.',
      { requiredEntryPoint: 'analytics retention sweep + cache invalidation', retentionDays: 7 },
      [caseIdFor(3, 301)],
    ),
  );
  checks.push(
    pending(
      'coach.scope.partial-source',
      'A partly indexed inventory must never be presented as complete. The report-side scope check (denominator withheld, warning shown, and a same-tenant reader who may see only one of three cited cases gets permitted counts plus only that example) needs the operator analytics routes.',
      { requiredEntryPoint: 'operator analytics overview/detail routes with per-case read authority' },
      [caseIdFor(3, 301), caseIdFor(3, 302), caseIdFor(3, 303)],
    ),
  );

  return section('scope', 'Source scope, retention and pending entry points', checks, {
    pendingEntryPoints: [
      'analytics inventory query + dirty-work queue (coverage cohort)',
      'analytics evaluation store claim/lease/publish (stale lease, retry ladder)',
      'analytics retention sweep + cache invalidation',
      'operator analytics routes (partial source scope, per-case evidence authority)',
    ],
  });
}
