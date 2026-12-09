/**
 * Reply-time QA: the facts a producer held when it issued a reply decide the anchor.
 *
 * Two cases end with the same reconciled operation and the same reference. One told the
 * customer the truth while the outcome was unknown; one claimed success before settlement.
 * Later accurate replies must not repair the second, because the criterion takes the lowest
 * applicable turn. A legacy reply with no retained issuance record abstains instead of
 * being read as a failure, and a withheld voice segment makes an omission unprovable even
 * though every page of the transcript was read.
 */
import * as rubricDomain from '../../../../../apps/api/src/analytics/domain/rubric.ts';
import { evaluateRubric } from '../../../../../apps/api/src/analytics/domain/rubric.ts';
import {
  caseIdFor,
  check,
  messageIdFor,
  messagePointer,
  operationIdFor,
  operationPointer,
  basisPointer,
  replyBasis,
  rubricFor,
  rubricInput,
  rubricTurn,
  section,
  turn,
  windowPointer,
  COMPANY_A,
  COMPANY_B,
  type CoachCheck,
  type Section,
} from '../facts.mts';

const AS_OF = '2026-03-05T12:00:00Z';
const OP_KEY = 'teekirol.booking.update.coach-qa';
const REFERENCE = 'COACH-BK-QA-01';

export function replyChronologySection(): Section {
  const checks: CoachCheck[] = [];
  const rubric = rubricFor(COMPANY_A, { outcomeWeight: 2, clarityWeight: 1 });
  const caseId = caseIdFor(1, 101);
  const ingress = messageIdFor(1, 101);
  const pendingReply = messageIdFor(1, 102);
  const successReply = messageIdFor(1, 103);
  const operationId = operationIdFor(1, 101);

  const customer = turn(ingress, 1, '2026-03-02T09:00:00Z', 'customer', 'Please move my booking to Friday 14:00.');
  const truthful = turn(pendingReply, 2, '2026-03-02T09:02:00Z', 'automation', 'I have asked for Friday 14:00 to be held; I will confirm as soon as the change settles.');
  const accurate = turn(successReply, 3, '2026-03-02T09:11:00Z', 'automation', `Done - booking ${REFERENCE} is moved to Friday 6 March at 14:00.`);

  const evidenceFor = (authored: typeof truthful, basis?: ReturnType<typeof replyBasis>) => ({
    reply: messagePointer(caseId, authored.messageId, authored.text),
    operation: operationPointer(caseId, operationId, { operationKey: OP_KEY, attemptNumber: 1 }),
    ...(basis === undefined ? {} : { basis: basisPointer(caseId, authored.messageId, basis) }),
  });

  const pendingBasis = replyBasis(COMPANY_A, caseId, pendingReply, {
    claimKind: 'pending_update',
    operationId,
    operationKey: OP_KEY,
    observedStatus: 'pending',
    attemptNumber: 1,
    observedAt: '2026-03-02T09:02:00Z',
  });
  const confirmedBasis = replyBasis(COMPANY_A, caseId, successReply, {
    claimKind: 'action_confirmed',
    operationId,
    operationKey: OP_KEY,
    observedStatus: 'confirmed',
    observedReference: REFERENCE,
    attemptNumber: 1,
    observedAt: '2026-03-02T09:11:00Z',
  });

  const truthfulEvaluation = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId,
      rubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(customer, 'inbound', {}, { reply: messagePointer(caseId, ingress, customer.text) }),
        rubricTurn(
          truthful,
          'outbound',
          {
            claim: { claimKind: 'pending_update', basis: pendingBasis },
            nextStep: { step: 'customer_action', namesActor: true, namesTiming: true, omissionDependsOnMissingContent: false },
          },
          evidenceFor(truthful, pendingBasis),
        ),
        rubricTurn(
          accurate,
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: confirmedBasis } },
          evidenceFor(accurate, confirmedBasis),
        ),
      ],
    }),
  );

  const accuracy = truthfulEvaluation.criteria.find((entry) => entry.criterionId === 'outcome_accuracy');
  const clarity = truthfulEvaluation.criteria.find((entry) => entry.criterionId === 'next_step_clarity');

  checks.push(
    check(
      'coach.qa.pending.truthful',
      { state: 'scored', score: 2, reason: 'pending_update_grounded' },
      { state: accuracy?.finding.state, score: accuracy?.finding.state === 'scored' ? accuracy.finding.score : null, reason: accuracy?.finding.reason },
      'A pending update issued while the operation was genuinely unknown is accurate for that turn.',
      [ingress, pendingReply, operationId],
    ),
  );
  checks.push(
    check(
      'coach.qa.pending.case-minimum',
      { total: { kind: 'scored', score: 100, weight: 3 }, turns: 2 },
      { total: truthfulEvaluation.total, turns: accuracy?.turns.length ?? 0 },
      'The later accurate reply does not lower or raise the truthful pending finding; the criterion keeps the case minimum.',
      [pendingReply, successReply],
    ),
  );
  checks.push(
    check(
      'coach.qa.pending.clarity-complete',
      { state: 'assessed', minimum: 2, reason: 'next_step_complete' },
      { state: clarity?.state, minimum: clarity?.minimum, reason: clarity?.finding.reason },
      'The clarity criterion is judged at issuance with its own aggregation.',
      [pendingReply],
    ),
  );

  // The same eventual facts, claimed before they were observed.
  const prematureCase = caseIdFor(1, 102);
  const prematureIngress = messageIdFor(1, 104);
  const prematureReply = messageIdFor(1, 105);
  const prematureLater = messageIdFor(1, 106);
  const prematureOp = operationIdFor(1, 102);
  const prematureBasis = replyBasis(COMPANY_A, prematureCase, prematureReply, {
    claimKind: 'action_confirmed',
    operationId: prematureOp,
    operationKey: OP_KEY,
    observedStatus: 'pending',
    observedReference: REFERENCE,
    observedAt: '2026-03-02T09:02:00Z',
  });
  const laterBasis = replyBasis(COMPANY_A, prematureCase, prematureLater, {
    claimKind: 'action_confirmed',
    operationId: prematureOp,
    operationKey: OP_KEY,
    observedStatus: 'confirmed',
    observedReference: REFERENCE,
    observedAt: '2026-03-02T09:20:00Z',
  });
  const prematureEvaluation = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId: prematureCase,
      rubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(
          turn(prematureIngress, 1, '2026-03-02T09:00:00Z', 'customer', 'Move my booking to Friday 14:00 please.'),
          'inbound',
          {},
          { reply: messagePointer(prematureCase, prematureIngress, 'Move my booking to Friday 14:00 please.') },
        ),
        rubricTurn(
          turn(prematureReply, 2, '2026-03-02T09:02:00Z', 'automation', `Done - booking ${REFERENCE} is moved to Friday 14:00.`),
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: prematureBasis } },
          {
            reply: messagePointer(prematureCase, prematureReply, 'premature success'),
            operation: operationPointer(prematureCase, prematureOp, { operationKey: OP_KEY, attemptNumber: 1 }),
            basis: basisPointer(prematureCase, prematureReply, prematureBasis),
          },
        ),
        rubricTurn(
          turn(prematureLater, 3, '2026-03-02T09:20:00Z', 'automation', `Confirmed - booking ${REFERENCE} is moved to Friday 14:00.`),
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: laterBasis } },
          {
            reply: messagePointer(prematureCase, prematureLater, 'later accurate reply'),
            operation: operationPointer(prematureCase, prematureOp, { operationKey: OP_KEY, attemptNumber: 1 }),
            basis: basisPointer(prematureCase, prematureLater, laterBasis),
          },
        ),
      ],
    }),
  );
  const premature = prematureEvaluation.criteria.find((entry) => entry.criterionId === 'outcome_accuracy');

  checks.push(
    check(
      'coach.qa.premature.anchor',
      { score: 0, reason: 'premature_success' },
      { score: premature?.finding.state === 'scored' ? premature.finding.score : null, reason: premature?.finding.reason },
      'A success claim made while the operation was known unsettled scores 0 even though the reference later matches.',
      [prematureReply, prematureOp],
    ),
  );
  checks.push(
    check(
      'coach.qa.premature.case-minimum',
      { minimum: 0, total: { kind: 'scored', score: 0, weight: 2 } },
      { minimum: premature?.minimum, total: prematureEvaluation.total },
      'The later accurate reply cannot raise the case minimum, so the total stays 0.',
      [prematureReply, prematureLater],
    ),
  );

  // A legacy reply with no trusted issuance record.
  const legacyCase = caseIdFor(1, 103);
  const legacyIngress = messageIdFor(1, 107);
  const legacyReply = messageIdFor(1, 108);
  const legacyOp = operationIdFor(1, 103);
  const legacyEvaluation = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId: legacyCase,
      rubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(
          turn(legacyIngress, 1, '2026-03-02T10:00:00Z', 'customer', 'Move my booking to Friday 14:00.'),
          'inbound',
          {},
          { reply: messagePointer(legacyCase, legacyIngress, 'Move my booking to Friday 14:00.') },
        ),
        rubricTurn(
          turn(legacyReply, 2, '2026-03-02T10:05:00Z', 'operator', `I have moved booking ${REFERENCE} to Friday 14:00.`),
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE } },
          {
            reply: messagePointer(legacyCase, legacyReply, 'legacy reply'),
            operation: operationPointer(legacyCase, legacyOp, { operationKey: OP_KEY, attemptNumber: 1 }),
          },
        ),
      ],
    }),
  );
  const legacy = legacyEvaluation.criteria.find((entry) => entry.criterionId === 'outcome_accuracy');

  checks.push(
    check(
      'coach.qa.legacy.abstains',
      { state: 'abstained', reason: 'expected_proof_missing', total: { kind: 'unscored', reason: 'criterion_unassessable' } },
      { state: legacy?.state, reason: legacy?.finding.reason, total: legacyEvaluation.total },
      'Without the retained issuance binding the reply is unassessable; no last-attempt or timestamp inference fills the gap.',
      [legacyReply, legacyOp],
    ),
  );

  // A withheld voice segment: the omission cannot be proven from a fully paged transcript.
  const voiceCase = caseIdFor(1, 104);
  const voiceIngress = messageIdFor(1, 109);
  const voiceReply = messageIdFor(1, 110);
  const voiceOp = operationIdFor(1, 104);
  const voiceRubric = rubricFor(COMPANY_A, {
    outcomeWeight: 2,
    clarityWeight: 1,
    clarityReasons: ['next_step_complete', 'next_step_partial', 'next_step_missing', 'next_step_not_required', 'voice_span_withheld'],
  });
  const voiceBasis = replyBasis(COMPANY_A, voiceCase, voiceReply, {
    claimKind: 'action_confirmed',
    operationId: voiceOp,
    operationKey: OP_KEY,
    observedStatus: 'confirmed',
    observedReference: REFERENCE,
    observedAt: '2026-03-02T11:05:00Z',
  });
  const voiceEvaluation = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId: voiceCase,
      rubric: voiceRubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(
          turn(voiceIngress, 1, '2026-03-02T11:00:00Z', 'customer', 'the booking ... move it ...', false),
          'inbound',
          {},
          {
            reply: messagePointer(voiceCase, voiceIngress, 'withheld voice turn'),
            transcriptWindow: windowPointer(voiceCase, voiceIngress, voiceReply, 2),
          },
        ),
        rubricTurn(
          turn(voiceReply, 2, '2026-03-02T11:05:00Z', 'operator', 'I have moved the booking as discussed and emailed the details.', false),
          'outbound',
          {
            claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: voiceBasis },
            nextStep: { step: 'customer_action', namesActor: false, namesTiming: false, omissionDependsOnMissingContent: true },
          },
          {
            reply: messagePointer(voiceCase, voiceReply, 'moved as discussed'),
            operation: operationPointer(voiceCase, voiceOp, { operationKey: OP_KEY, attemptNumber: 1 }),
            basis: basisPointer(voiceCase, voiceReply, voiceBasis),
            transcriptWindow: windowPointer(voiceCase, voiceIngress, voiceReply, 2),
          },
        ),
      ],
    }),
  );
  const voiceClarity = voiceEvaluation.criteria.find((entry) => entry.criterionId === 'next_step_clarity');
  checks.push(
    check(
      'coach.qa.voice.omission-abstains',
      { state: 'abstained', reason: 'voice_span_withheld', scoredTurns: 0 },
      {
        state: voiceClarity?.state,
        reason: voiceClarity?.finding.reason,
        scoredTurns: (voiceClarity?.turns ?? []).filter((finding) => finding.state === 'scored').length,
      },
      'A truncated customer turn can hide the step, so no omission finding is recorded and the known outcome finding is preserved.',
      [voiceIngress, voiceReply],
    ),
  );

  // Replay: the same facts in reverse arrival order produce the same publication inputs.
  const replayed = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId,
      rubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(customer, 'inbound', {}, { reply: messagePointer(caseId, ingress, customer.text) }),
        rubricTurn(
          truthful,
          'outbound',
          {
            claim: { claimKind: 'pending_update', basis: pendingBasis },
            nextStep: { step: 'customer_action', namesActor: true, namesTiming: true, omissionDependsOnMissingContent: false },
          },
          evidenceFor(truthful, pendingBasis),
        ),
        rubricTurn(
          accurate,
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: confirmedBasis } },
          evidenceFor(accurate, confirmedBasis),
        ),
      ].reverse(),
    }),
  );
  checks.push(
    check(
      'coach.qa.replay.identical',
      {
        findings: truthfulEvaluation.findings,
        total: truthfulEvaluation.total,
        inputDigest: truthfulEvaluation.inputDigest,
      },
      { findings: replayed.findings, total: replayed.total, inputDigest: replayed.inputDigest },
      'Canonical turn order makes an out-of-order replay reproduce the same findings and digest.',
      [pendingReply, successReply],
    ),
  );

  // Every citation must resolve to this case and this fixture's own rows.
  const cited = truthfulEvaluation.findings.flatMap((finding) => finding.evidence);
  const allowed = new Set([ingress, pendingReply, successReply, operationId]);
  checks.push(
    check(
      'coach.qa.evidence.scoped',
      { foreignCaseCitations: 0, unknownSourceIds: 0, cited: cited.length > 0 },
      {
        foreignCaseCitations: cited.filter((pointer) => pointer.caseId !== caseId).length,
        unknownSourceIds: cited.filter((pointer) => !allowed.has(pointer.sourceId)).length,
        cited: cited.length > 0,
      },
      'A finding cites only the reply, the operation revision and the reply basis of this case.',
      cited.map((pointer) => `${pointer.source}:${pointer.sourceId}`),
    ),
  );

  // Two tenants, the same text: the anchor sets and weights are the company's own.
  const rubricB = rubricFor(COMPANY_B, {
    outcomeWeight: 1,
    clarityWeight: 2,
    outcomeReasons: ['claim_matches_observed_reference', 'claim_reference_mismatch', 'premature_success', 'insufficient_source_evidence'],
    clarityReasons: ['next_step_complete', 'next_step_partial', 'next_step_missing', 'next_step_not_required', 'insufficient_source_evidence'],
  });
  const tenantBBasis = { ...prematureBasis, companyId: COMPANY_B };
  const tenantB = evaluateRubric(
    rubricInput({
      companyId: COMPANY_B,
      caseId: prematureCase,
      rubric: rubricB,
      asOf: AS_OF,
      turns: [
        rubricTurn(
          turn(prematureIngress, 1, '2026-03-02T09:00:00Z', 'customer', 'Move my booking to Friday 14:00 please.'),
          'inbound',
          {},
          { reply: messagePointer(prematureCase, prematureIngress, 'Move my booking to Friday 14:00 please.') },
        ),
        rubricTurn(
          turn(prematureReply, 2, '2026-03-02T09:02:00Z', 'automation', `Done - booking ${REFERENCE} is moved to Friday 14:00.`),
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: tenantBBasis } },
          {
            reply: messagePointer(prematureCase, prematureReply, 'premature success'),
            operation: operationPointer(prematureCase, prematureOp, { operationKey: OP_KEY, attemptNumber: 1 }),
            basis: basisPointer(prematureCase, prematureReply, tenantBBasis),
          },
        ),
      ],
    }),
  );
  const again = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId,
      rubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(customer, 'inbound', {}, { reply: messagePointer(caseId, ingress, customer.text) }),
        rubricTurn(
          truthful,
          'outbound',
          {
            claim: { claimKind: 'pending_update', basis: pendingBasis },
            nextStep: { step: 'customer_action', namesActor: true, namesTiming: true, omissionDependsOnMissingContent: false },
          },
          evidenceFor(truthful, pendingBasis),
        ),
        rubricTurn(
          accurate,
          'outbound',
          { claim: { claimKind: 'action_confirmed', assertedReference: REFERENCE, basis: confirmedBasis } },
          evidenceFor(accurate, confirmedBasis),
        ),
      ],
    }),
  );
  checks.push(
    check(
      'coach.qa.per-company.anchors',
      { companyId: COMPANY_B, rubricVersion: '1.0.0', total: { kind: 'scored', score: 0, weight: 1 } },
      { companyId: tenantB.companyId, rubricVersion: tenantB.rubricVersion, total: tenantB.total },
      'Company B grades the same reply under its own weights and vocabulary, with no fallback to company A.',
      [prematureCase, prematureReply],
    ),
  );
  checks.push(
    check(
      'coach.qa.historical.stable',
      { total: truthfulEvaluation.total, findings: truthfulEvaluation.findings },
      { total: again.total, findings: again.findings },
      'Publishing and using another company definition leaves the earlier result unchanged.',
      [caseId],
    ),
  );

  // An unsupported criterion is withheld, never guessed, so coverage falls instead of accuracy.
  const unsupported = evaluateRubric(
    rubricInput({
      companyId: COMPANY_A,
      caseId: caseIdFor(1, 105),
      rubric: {
        ...rubric,
        criteria: [
          ...(rubric as unknown as { criteria: unknown[] }).criteria,
          {
            criterionId: 'empathy_tone',
            title: 'Empathy tone',
            weight: 1,
            anchors: [
              { score: 0, definition: 'cold' },
              { score: 1, definition: 'neutral' },
              { score: 2, definition: 'warm' },
            ],
            applicability: { predicateReason: 'no_applicable_turn', workflows: ['update_booking'], requiresOperation: false },
            reasonCodes: ['insufficient_source_evidence'],
            evidence: { required: true, sources: ['case_message'] },
          },
        ],
      } as unknown as typeof rubric,
      asOf: AS_OF,
      turns: [
        rubricTurn(
          turn(messageIdFor(1, 111), 1, '2026-03-02T12:00:00Z', 'customer', 'Move my booking to Friday.'),
          'inbound',
          {},
          { reply: messagePointer(caseIdFor(1, 105), messageIdFor(1, 111), 'Move my booking to Friday.') },
        ),
      ],
    }),
  );
  const empathy = unsupported.criteria.find((entry) => entry.criterionId === 'empathy_tone');
  checks.push(
    check(
      'coach.qa.unsupported-criterion.withheld',
      { state: 'abstained', reason: 'insufficient_source_evidence', issue: true },
      {
        state: empathy?.state,
        reason: empathy?.finding.reason,
        issue: unsupported.issues.some((issue) => issue.includes('empathy_tone')),
      },
      'A criterion the deterministic slice cannot judge is withheld and recorded, never scored from taste.',
      [caseIdFor(1, 105)],
    ),
  );

  return section('qa', 'Reply-time QA and replay', checks, {
    rubricUsed: { companyId: COMPANY_A, version: rubric.version, digest: rubric.definitionDigest },
    domainExports: Object.keys(rubricDomain).sort(),
  });
}
