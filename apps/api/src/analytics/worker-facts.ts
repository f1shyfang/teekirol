import { holdDispositionKindSchema } from '@teekirol/shared-types';
import { COACH_RUBRIC_SELECTOR, contradictsReplySlot, missingReplySource, namedCustomerAction, namedExpectedTiming, namedOperatorAction } from './reply-issuance.js';
/**
 * The evidence reader: stored analytics records into the domain's own fact types.
 *
 * Everything here is a pure translation. It decides nothing: which rubric is in force, which
 * sentence a reply owes the customer, whether a hold disqualifies an outcome — all of that
 * belongs to the reducers in `./domain`, which are handed facts and a clock. This module's
 * only job is to stop a stored record from becoming a different fact on the way in.
 *
 * Three narrowings matter:
 *
 * - **The workflow.** A case names its workflow; a provisional ticket has no case, so it has
 *   no workflow. QA needs one, so a provisional ticket is not graded — the spec withholds
 *   case-dependent criteria from an unlinked identity, and a rubric that cannot say which
 *   workflow applies cannot grade either.
 * - **The next step.** The clarity criterion grades the next step that was due at a turn.
 *   `nextStepFacts` reads it from the reply's own recorded claim and body. That is the one
 *   place this reader interprets text, so the phrase lists are exported and named: a
 *   company that words its next steps differently has to change its fixture, not guess.
 * - **The evidence.** A citation always names the stored row and the version that was read.
 *   A message citation carries the fingerprint of the body instead of the body, so a derived
 *   record can prove which text it was derived from without becoming a second copy of it.
 */
import {
  evidenceScopeIssues,
  normalizeAnalyticsText,
  selectAgreementVersion,
  selectRubricVersion,
  type AnalyticsEvidencePointer,
  type AnalyticsLifecycleEvent,
  type AnalyticsSubject,
  type BookingAgreementVersion,
  type CaseStatus,
  type OperationStatus,
  type ResolutionClaim,
  type RubricVersion,
  type TaxonomyVersion,
  type Workflow,
} from '@teekirol/shared-types';

import type {
  RubricEvaluationInput,
  RubricTurnFacts,
  ShadowAuthorityFacts,
  ShadowCaseFacts,
  ShadowEffectFacts,
  ShadowFacts,
  ShadowHistoryFacts,
  ShadowOperationFacts,
  NextStepFacts,
  TopicClassificationInput,
  TopicTurnFacts,
} from './domain/index.js';
import type { BookingProofResult, BookingProofVerified } from './booking-proof.js';
import type { WorkerOperation, WorkerSnapshot, WorkerTurn } from './worker-port.js';
import { textFingerprint } from './domain/index.js';

// ---------------------------------------------------------------------------
// Definitions in force
// ---------------------------------------------------------------------------

const WORKFLOWS: readonly Workflow[] = [
  'update_booking',
  'issue_refund',
  'replace_card',
  'verify_identity',
];

const CASE_STATUSES: readonly CaseStatus[] = [
  'open',
  'awaiting_customer',
  'awaiting_operator',
  'awaiting_approval',
  'awaiting_backend',
  'resolved',
  'closed',
  'handed_off',
];

const OPERATION_STATUSES: readonly OperationStatus[] = [
  'pending',
  'in_flight',
  'confirmed',
  'rejected',
  'failed',
  'unknown',
];

export interface DefinitionsInForce {
  readonly rubric: RubricVersion | null;
  readonly taxonomy: TaxonomyVersion | null;
  readonly agreement: BookingAgreementVersion | null;
}

/**
 * Which version of each definition governed this ticket.
 *
 * The selector is the ticket's first persisted contact time — case creation for a case,
 * first sight for a provisional message — and the interval is half-open. A rubric is
 * selected by workflow as well, because a version may cover only some of them. There is no
 * fallback to another version or another company: no match is `null`, and the caller
 * records why it could not grade.
 */
export function selectDefinitionsInForce(snapshot: WorkerSnapshot): DefinitionsInForce {
  const companyId = snapshot.subject.companyId;
  const at = snapshot.caseCreatedAt ?? snapshot.firstSeenAt;
  const workflow = workflowOf(snapshot);
  const rubric =
    workflow === null
      ? null
      : selectRubricVersion(snapshot.definitions.rubrics, { companyId, at, workflow });
  const taxonomy = selectTaxonomyVersion(snapshot.definitions.taxonomies, { companyId, at });
  const agreement = selectAgreementVersion(snapshot.definitions.agreements, { companyId, at });
  return { rubric, taxonomy, agreement };
}

/** The taxonomy in force at an instant. The shared contracts select rubrics and agreements. */
export function selectTaxonomyVersion(
  versions: readonly TaxonomyVersion[],
  input: { readonly companyId: string; readonly at: string },
): TaxonomyVersion | null {
  const at = Date.parse(input.at);
  return (
    versions.find(
      (version) =>
        version.companyId === input.companyId &&
        version.status === 'published' &&
        Date.parse(version.effectiveFrom) <= at &&
        (version.effectiveTo === undefined || at < Date.parse(version.effectiveTo)),
    ) ?? null
  );
}

/** The case's workflow, or null for a ticket that has no case yet. */
export function workflowOf(snapshot: WorkerSnapshot): Workflow | null {
  const workflow = snapshot.case?.workflow;
  if (workflow === undefined) return null;
  return WORKFLOWS.includes(workflow as Workflow) ? (workflow as Workflow) : null;
}

// ---------------------------------------------------------------------------
// Citations
// ---------------------------------------------------------------------------

/** A message citation: the stored row, the instant it was written, and its fingerprint. */
export function messageCitation(turn: WorkerTurn, subject: AnalyticsSubject): AnalyticsEvidencePointer {
  const pointer: AnalyticsEvidencePointer = {
    source: 'case_message',
    sourceId: turn.messageId,
    sourceVersion: turn.createdAt,
    ...(subject.kind === 'case' ? { caseId: subject.caseId } : {}),
    messageId: turn.messageId,
    digest: textFingerprint(turn.text),
    structured: {
      direction: turn.direction,
      contentKind: turn.contentKind,
      ...(turn.resolutionClaimKind === null ? {} : { claimKind: turn.resolutionClaimKind }),
    },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

/** The issuance basis a reply was written with: what its producer had observed. */
export function basisCitation(turn: WorkerTurn, subject: AnalyticsSubject): AnalyticsEvidencePointer {
  const basis = turn.replyBasis;
  if (basis === null) throw new TypeError('a reply without a basis has no issuance citation');
  const pointer: AnalyticsEvidencePointer = {
    source: 'reply_basis',
    sourceId: basis.replyMessageId,
    sourceVersion: basis.claimDigest,
    ...(subject.kind === 'case' ? { caseId: subject.caseId } : {}),
    messageId: basis.replyMessageId,
    structured: {
      claimKind: basis.claimKind,
      ...(basis.observedStatus === undefined ? {} : { observedStatus: basis.observedStatus }),
      ...(basis.observedAttemptNumber === undefined
        ? {}
        : { observedAttemptNumber: basis.observedAttemptNumber }),
      ...(basis.observedReference === undefined ? {} : { observedReference: basis.observedReference }),
    },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

/** The operation revision a claim is judged against. */
export function operationCitation(
  operation: WorkerOperation,
  subject: AnalyticsSubject,
): AnalyticsEvidencePointer {
  const pointer: AnalyticsEvidencePointer = {
    source: 'operation',
    sourceId: operation.operationId,
    sourceVersion: operation.parametersDigest,
    ...(subject.kind === 'case' ? { caseId: subject.caseId } : {}),
    structured: {
      status: operation.status,
      statusDetail: operation.statusDetail,
      ...(operation.externalReference === null ? {} : { externalReference: operation.externalReference }),
    },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

/** The dispatch binding the guard proved, cited by its own id and revision. */
export function dispatchCitation(
  operation: WorkerOperation,
  subject: AnalyticsSubject,
): AnalyticsEvidencePointer | null {
  const authorization = operation.dispatchAuthorization;
  if (authorization === null || subject.kind !== 'case') return null;
  const pointer: AnalyticsEvidencePointer = {
    source: 'dispatch_authorization',
    sourceId: authorization.authorizationId,
    sourceVersion: authorization.confirmation.digest,
    caseId: subject.caseId,
    structured: {
      operationKey: authorization.operationKey,
      workflow: authorization.workflow,
      action: authorization.action,
      resourceType: authorization.resource.type,
      confirmedAt: authorization.confirmation.confirmedAt,
      dispatchAt: authorization.dispatchAt,
    },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

/**
 * The complete inspected interval, for a finding that rests on an omission.
 *
 * There is no single message to point at, so the pointer names the last inspected turn and
 * carries the bounds and the count as structured fields: a reviewer can re-read exactly the
 * span that was searched, and the citation cannot be mistaken for one message of it.
 */
export function transcriptWindowCitation(
  snapshot: WorkerSnapshot,
  subject: AnalyticsSubject,
): AnalyticsEvidencePointer | null {
  const last = snapshot.turns[snapshot.turns.length - 1];
  const first = snapshot.turns[0];
  if (last === undefined || first === undefined) return null;
  const pointer: AnalyticsEvidencePointer = {
    source: 'case_message',
    sourceId: last.messageId,
    sourceVersion: last.createdAt,
    ...(subject.kind === 'case' ? { caseId: subject.caseId } : {}),
    messageId: last.messageId,
    structured: {
      inspectedTurns: snapshot.turns.length,
      firstAt: first.createdAt,
      lastAt: last.createdAt,
      complete: snapshot.incomplete.length === 0,
    },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

function assertCitationScope(pointer: AnalyticsEvidencePointer, subject: AnalyticsSubject): void {
  const problem = evidenceScopeIssues(pointer, subject, subject.companyId)[0];
  if (problem !== undefined) throw new TypeError(problem);
}

/** Every distinct citation a set of findings already carries, bounded and de-duplicated. */
export function citationsOf(
  findings: readonly { readonly evidence: readonly AnalyticsEvidencePointer[] }[],
): AnalyticsEvidencePointer[] {
  const seen = new Map<string, AnalyticsEvidencePointer>();
  for (const finding of findings) {
    for (const pointer of finding.evidence) {
      const key = `${pointer.source}:${pointer.sourceId}:${pointer.sourceVersion}`;
      if (!seen.has(key)) seen.set(key, pointer);
    }
  }
  return [...seen.values()].slice(0, 60);
}

// ---------------------------------------------------------------------------
// QA
// ---------------------------------------------------------------------------

/** Redact before literal evaluation while keeping source span offsets stable. */
function redactedTurnText(text: string): string {
  const mask = (value: string): string => ' '.repeat(value.length);
  return text
    .slice(0, 8_000)
    .replace(/<[^>\r\n]*>/gu, mask)
    .replace(/\b(?:https?:\/\/|www\.)[^\s<]+/giu, mask)
    .replace(/\b[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/gu, mask)
    .replace(/(?:\+\d[\d(). -]{6,}\d|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)/gu, mask)
    .replace(
      /(\b(?:password|token|secret|otp|pin|(?:verification|access|gate|door)\s+code)(?:\s+(?:is|was)\s+|\s*[:=]\s*))([A-Z0-9_-]{3,})/giu,
      (_match, prefix: string, value: string) => prefix + mask(value),
    );
}

export function nextStepFacts(
  turn: WorkerTurn,
  linkedTurnMissing = false,
  customerOnly = false,
): NextStepFacts | undefined {
  if (turn.direction !== 'outbound') return undefined;
  const kind = turn.resolutionClaimKind;
  const due = turn.replyBasis?.expectedNextStep;
  if (due?.actor === 'none' || (due === undefined && (kind === 'none' || kind === 'answer_from_record' || kind === 'action_confirmed'))) {
    return { step: 'none_required', namesActor: false, namesTiming: false, omissionDependsOnMissingContent: false };
  }
  if (kind === null && due === undefined) return undefined;
  const body = redactedTurnText(turn.text);
  const step = due?.actor === 'customer' ? 'customer_action' :
    due?.actor === 'operator' ? 'operator_action' : due?.actor === 'automatic' ? 'automatic' :
    kind === 'pending_update' ? 'automatic' : 'customer_action';
  const known = due !== undefined || (kind === 'pending_update' && turn.replyBasis?.observedStatus !== undefined);
  const missing = missingReplySource({
    channel: turn.channel, replyComplete: turn.contentComplete,
    linkedTurnMissing, stepIndependentlyKnown: known,
  });
  const time = due?.deadlinePhrase ?? (due?.deadline === undefined ? undefined : `by ${due.deadline.slice(11, 16)}`);
  const namesActor = step === 'customer_action' ? namedCustomerAction(body) :
    !customerOnly && namedOperatorAction(body);
  return {
    step, namesActor, namesTiming: (step === 'customer_action' || !customerOnly) && time !== undefined && namedExpectedTiming(time, body),
    omissionDependsOnMissingContent: false,
    ...(missing === undefined ? {} : { missingSourceReason: missing }),
    ...(known ? {} : { issuanceRecorded: false }),
  };
}

/**
 * The QA input for one case.
 *
 * Every outbound turn is a graded turn: it is where the assistant made a claim or owed a
 * step. `orderingProvable` is true only when the reply carried an issuance basis that was
 * recorded no later than the reply itself, because that is what makes the claim's causal
 * history retained rather than reconstructed from today's reconciled rows.
 */
export function buildRubricInput(input: {
  readonly snapshot: WorkerSnapshot;
  readonly rubric: RubricVersion;
  readonly workflow: Workflow;
  readonly language: string;
  readonly evaluator: RubricEvaluationInput['evaluator'];
}): RubricEvaluationInput {
  const { snapshot, rubric, workflow } = input;
  const subject = snapshot.subject;
  const window = transcriptWindowCitation(snapshot, subject);
  const inboundAvailability = new Map(snapshot.turns
    .filter((turn) => turn.direction === 'inbound')
    .map((turn) => [turn.messageId, turn.contentComplete]));

  const turns: RubricTurnFacts[] = snapshot.turns
    .filter((turn) => turn.direction === 'outbound')
    .map((turn) => {
      const basis = turn.replyBasis;
      // Ordering is a separate question from proof: a legacy reply with no basis still has a
      // provable order, and it is the missing basis that makes its claim unassessable.
      const orderingProvable =
        turn.contentComplete &&
        (basis === null ||
          (Date.parse(basis.observedAt) <= Date.parse(turn.createdAt) &&
            Date.parse(basis.recordedAt) <= Date.parse(turn.createdAt)));
      const operation =
        basis?.operationId === undefined
          ? undefined
          : snapshot.operations.find((entry) => entry.operationId === basis.operationId);
      const claimKind =
        turn.resolutionClaimKind === 'action_confirmed' || turn.resolutionClaimKind === 'pending_update'
          ? turn.resolutionClaimKind
          : null;
      const asserted = assertedReferenceOf(turn);
      const omittedReference = claimKind === 'action_confirmed' &&
        basis?.observedStatus === 'confirmed' && basis.observedReference !== undefined &&
        turn.contentComplete && turn.provenance?.authenticated === true &&
        !turn.text.includes(basis.observedReference);
      const customerOnly = rubric.criteria.some((criterion) => criterion.criterionId === 'next_step_clarity' &&
        criterion.anchors.some((anchor) => anchor.score === 0 && /customer must take/iu.test(anchor.definition)));
      const step = nextStepFacts(turn, turn.inReplyToMessageId !== undefined &&
        inboundAvailability.get(turn.inReplyToMessageId) !== true, customerOnly);
      const issuanceContradiction = claimKind === 'action_confirmed' && turn.contentComplete &&
        contradictsReplySlot(redactedTurnText(turn.text), basis?.observedSlot);
      return {
        messageId: turn.messageId,
        sequence: turn.sequence,
        direction: turn.direction,
        issuedAt: turn.createdAt,
        contentComplete: turn.contentComplete,
        orderingProvable,
        ...(claimKind === null
          ? {}
          : {
              claim: {
                claimKind,
                ...(asserted === undefined ? {} : { assertedReference: asserted }),
                ...(omittedReference ? { detailOmitted: true } : {}),
                ...(issuanceContradiction ? { issuanceContradiction: true } : {}),
                ...(basis === null ? {} : { basis }),
              },
            }),
        ...(step === undefined
          ? {}
          : { nextStep: step }),
        evidence: {
          reply: messageCitation(turn, subject),
          ...(basis === null ? {} : { basis: basisCitation(turn, subject) }),
          ...(operation === undefined ? {} : { operation: operationCitation(operation, subject) }),
          ...(window === null ? {} : { transcriptWindow: window }),
        },
      } satisfies RubricTurnFacts;
    });

  const criteria: Record<string, 'outcome_accuracy' | 'next_step_clarity'> = {};
  for (const { criterionId } of rubric.criteria) {
    if (criterionId === 'outcome_accuracy' || criterionId === 'next_step_clarity') {
      criteria[criterionId] = criterionId;
    }
  }

  return {
    companyId: subject.companyId,
    subject,
    workflow,
    language: input.language,
    asOf: snapshot.asOf,
    rubric,
    ruleSelector: { selectorVersion: COACH_RUBRIC_SELECTOR, criteria },
    evaluator: input.evaluator,
    caseHasOperation: snapshot.operations.length > 0,
    turns,
  };
}

/** The final reference a reply named, from the claim it was stored with. */
export function assertedReferenceOf(turn: WorkerTurn): string | undefined {
  const claim = turn.resolutionClaim;
  if (!isRecord(claim)) return undefined;
  if (claim['kind'] !== 'action_confirmed') return undefined;
  const reference = claim['externalReference'];
  return typeof reference === 'string' && reference.length > 0 ? reference : undefined;
}

/** The claim a reply was stored with, when it is one the contracts define. */
export function resolutionClaimOf(turn: WorkerTurn): ResolutionClaim | null {
  const claim = turn.resolutionClaim;
  return isRecord(claim) && typeof claim['kind'] === 'string' ? (claim as unknown as ResolutionClaim) : null;
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

/**
 * The topic input for one ticket.
 *
 * Only customer turns are classified, in canonical order. A provisional ticket carries its
 * own single message and nothing else, which is why its citations cannot reach case evidence.
 */
export function buildTopicInput(input: {
  readonly snapshot: WorkerSnapshot;
  readonly taxonomy: TaxonomyVersion;
  readonly rulesVersion: string;
  readonly language: string;
}): TopicClassificationInput {
  const { snapshot, taxonomy } = input;
  const turns: TopicTurnFacts[] = snapshot.turns
    .filter((turn) => turn.direction === 'inbound')
    .map((turn) => ({
      messageId: turn.messageId,
      sequence: turn.sequence,
      issuedAt: turn.createdAt,
      author: turn.provenance?.authorKind ?? 'customer',
      text: redactedTurnText(turn.text),
      contentComplete: turn.contentComplete,
    }));

  return {
    companyId: snapshot.subject.companyId,
    subject: snapshot.subject,
    taxonomy,
    rulesVersion: input.rulesVersion,
    language: input.language,
    asOf: snapshot.asOf,
    turns,
  };
}

/** The taxonomy topic whose phrases ask what a change costs, when the tenant defines one. */
export function feeQuestionTopicOf(taxonomy: TaxonomyVersion): string | null {
  const feeWords = /\b(fee|fees|cost|charge|charges|price|how much)\b/i;
  for (const topic of taxonomy.topics) {
    const matches = topic.phrases.some((phrase) => feeWords.test(normalizeAnalyticsText(phrase).normalized));
    if (matches) return topic.topicId;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

export interface ShadowFactInput {
  readonly snapshot: WorkerSnapshot;
  readonly agreement: BookingAgreementVersion;
  readonly ruleVersion: string;
  readonly configVersion: string;
  readonly clock: string;
  /** The independent fixture proof for the outcome operation, or null when none was read. */
  readonly proof: BookingProofResult | null;
}

/**
 * The authoritative facts the eligibility reducer screens.
 *
 * Every branch fails closed. A record that is absent becomes `missing` or `not_distinguishable`
 * rather than a clean `none`, and a proof the ledger refused becomes the exclusion or the hold
 * it named — never a pass. Nothing in this function reads a QA score, a topic or a message
 * body, so swapping the assessment cannot change the answer.
 */
export function buildShadowFacts(input: ShadowFactInput): {
  readonly facts: ShadowFacts;
  readonly citations: readonly AnalyticsEvidencePointer[];
} {
  const { snapshot, agreement, proof } = input;
  const subject = snapshot.subject;
  if (snapshot.case === null || subject.kind !== 'case') {
    throw new TypeError('only a case carries a shadow entitlement');
  }
  const observe = snapshot.case;
  const workflow = workflowOf(snapshot);
  if (workflow === null) throw new TypeError(`the case names a workflow this slice does not cover`);
  const citations: AnalyticsEvidencePointer[] = [];

  const operation = outcomeOperationOf(snapshot);
  const proofRefusal = proof === null || proof.kind === 'verified' ? null : proof;
  const verified: BookingProofVerified | null = proof !== null && proof.kind === 'verified' ? proof : null;

  const escalation = escalationOf(snapshot);
  const badEffect = badEffectOf(snapshot, proofRefusal);
  const { operationFacts, operationCitations } = shadowOperationOf({
    snapshot,
    operation,
    verified,
    refusal: proofRefusal,
  });
  citations.push(...operationCitations);

  const authorization = operation?.dispatchAuthorization ?? null;
  const policyDecision =
    authorization === null
      ? undefined
      : snapshot.policyDecisions.find((entry) => entry.decisionId === authorization.policy.decisionId);
  const approval =
    policyDecision === undefined
      ? undefined
      : snapshot.approvals.find((entry) => entry.decisionId === policyDecision.decisionId);

  const authority: ShadowAuthorityFacts =
    authorization === null
      ? { binding: 'missing' }
      : {
          binding: 'present',
          authorizationId: authorization.authorizationId,
          scope: {
            companyId: authorization.companyId,
            caseId: authorization.caseId,
            action: authorization.action,
            workflow: authorization.workflow,
            resourceType: authorization.resource.type,
            resourceId: authorization.resource.id,
            operationId: authorization.operationId,
            operationKey: authorization.operationKey,
            permittedActions: [...authorization.permittedActions],
          },
          confirmer: {
            confirmationId: authorization.confirmation.confirmationId,
            actorId: authorization.actor.actorId,
            subjectActorId: authorization.actor.subjectActorId,
            confirmedByActorId: authorization.confirmation.confirmedByActorId,
            kind: authorization.actor.kind,
            parametersDigest: authorization.confirmation.parametersDigest,
            confirmedAt: authorization.confirmation.confirmedAt,
            digest: authorization.confirmation.digest,
          },
          verification: {
            confirmationAuthorized: authorization.verification.confirmation.authorized,
            dispatchAuthorized: authorization.verification.dispatch.authorized,
            revision: authorization.verification.dispatch.revision,
            subjectActorId: authorization.actor.subjectActorId,
            confirmedValidFrom: authorization.verification.confirmation.validFrom,
            confirmedValidUntil: authorization.verification.confirmation.expiresAt,
            dispatchedValidFrom: authorization.verification.dispatch.validFrom,
            dispatchedValidUntil: authorization.verification.dispatch.expiresAt,
          },
          policy: {
            decisionId: authorization.policy.decisionId,
            policyId: authorization.policy.policyId,
            version: authorization.policy.policyVersion,
            ...(authorization.policy.approvalId === undefined
              ? {}
              : { approvalId: authorization.policy.approvalId }),
            approved:
              policyDecision !== undefined &&
              policyDecision.policyId === authorization.policy.policyId &&
              policyDecision.policyVersion === authorization.policy.policyVersion &&
              (policyDecision.outcome === 'allow' ||
                (policyDecision.outcome === 'require_approval' &&
                  approval?.status === 'approved' &&
                  approval.approvalId === authorization.policy.approvalId)),
          },
          dispatchAt: authorization.dispatchAt,
        };
  const dispatchPointer = operation === null ? null : dispatchCitation(operation, subject);
  if (dispatchPointer !== null) citations.push(dispatchPointer);
  if (authorization !== null) {
    citations.push({
      source: 'confirmation',
      sourceId: authorization.confirmation.confirmationId,
      sourceVersion: authorization.confirmation.digest,
      caseId: subject.caseId,
      structured: {
        confirmedAt: authorization.confirmation.confirmedAt,
        dispatchAt: authorization.dispatchAt,
      },
    });
  }

  const caseFacts: ShadowCaseFacts = {
    status: observe.status as CaseStatus,
    reopen: reopenOf(snapshot),
    escalation,
    badEffect,
    dispute: disputeOf(snapshot),
    reviewerDisagreement: lifecycleOf(snapshot, 'adjudication_recorded').some((event) =>
      /reviewer_disagreement/.test(event.reasonCode),
    ),
    corroboration:
      verified !== null
        ? 'independent'
        : lifecycleOf(snapshot, 'manual_outcome_recorded').length > 0
          ? 'manual_outcome_only'
          : 'missing',
    sourceExpired: authorization !== null &&
      snapshot.retention !== null &&
      Date.parse(input.clock) >= Date.parse(authorization.dispatchAt) + snapshot.retention.derivedDays * 86_400_000,
    correctionRecorded: lifecycleOf(snapshot, 'correction_recorded').length > 0,
  };

  const history: ShadowHistoryFacts = {
    continuity:
      snapshot.incomplete.some((reason) => reason !== 'source_expired' && reason !== 'reply_source_expired')
        ? 'incomplete'
        : snapshot.provenanceTurns === 0 && snapshot.lifecycle.length === 0
          ? 'legacy_gap'
          : 'complete',
    capturedFrom: snapshot.firstSeenAt,
  };

  const effect: ShadowEffectFacts = {
    outcomeClass: 'verified_booking_change',
    operation: operationFacts,
    approval: {
      required: policyDecision?.approvalRequired === true,
      granted:
        approval?.status === 'approved' &&
        approval.approvalId === authorization?.policy.approvalId,
    },
  };

  for (const hold of snapshot.holds) {
    citations.push(holdCitation(hold.holdId, hold.openedAt, hold.dispositionRevision, subject));
  }
  for (const handoff of snapshot.handoffs) {
    citations.push(handoffCitation(handoff.handoffId, handoff.createdAt, subject));
  }

  const previous =
    snapshot.entitlement === null || snapshot.entitlement.currentDecisionId === null
      ? null
      : snapshot.entitlement.decisionState === null || snapshot.entitlement.decisionUnitCount === null
        ? null
        : {
            decisionId: snapshot.entitlement.currentDecisionId,
            state: snapshot.entitlement.decisionState as ShadowFacts['previous'] extends null
              ? never
              : NonNullable<ShadowFacts['previous']>['state'],
            unitCount: snapshot.entitlement.decisionUnitCount === 1 ? (1 as const) : (0 as const),
            ...(snapshot.entitlement.observationStartsAt === null ||
            snapshot.entitlement.observationDeadline === null
              ? {}
              : {
                  observation: {
                    startsAt: snapshot.entitlement.observationStartsAt,
                    deadline: snapshot.entitlement.observationDeadline,
                  },
                }),
          };

  const facts: ShadowFacts = {
    companyId: subject.companyId,
    caseId: subject.caseId,
    workflow,
    agreement,
    ticketCreatedAt: observe.createdAt,
    ruleVersion: input.ruleVersion,
    configVersion: input.configVersion,
    clock: input.clock,
    case: caseFacts,
    history,
    effect,
    authority,
    holds: [...snapshot.holds],
    holdDispositions: snapshot.holds.flatMap((hold) => {
      const kind = holdDispositionKindSchema.safeParse(hold.dispositionKind);
      const decidedAt = hold.dispositionRecordedAt;
      return kind.success && decidedAt !== undefined && Date.parse(decidedAt) <= Date.parse(input.clock)
        ? [{ holdId: hold.holdId, kind: kind.data, revision: hold.dispositionRevision, decidedAt }]
        : [];
    }),
    outstandingMerchantSends: snapshot.merchantOutstanding,
    previous,
  };
  return { facts, citations };
}

/**
 * The operation the case resolved on.
 *
 * A case can hold several attempts and several proposals; the outcome is the one whose
 * operation reached a terminal state with a reference. A confirmed, non-reconciling
 * operation wins, then the latest resolved one. Two candidates that disagree are not
 * resolved here — the reducer's contradictory-records row decides that — so this returns the
 * newest terminal operation and lets the reducer see only one outcome.
 */
export function outcomeOperationOf(snapshot: WorkerSnapshot): WorkerOperation | null {
  const terminal = snapshot.operations.filter(
    (operation) =>
      OPERATION_STATUSES.includes(operation.status as OperationStatus) &&
      OperationTerminal(operation.status as OperationStatus),
  );
  const confirmed = terminal.filter(
    (operation) => operation.status === 'confirmed' && !operation.requiresReconciliation,
  );
  const candidates = confirmed.length > 0 ? confirmed : terminal;
  if (candidates.length === 0) return null;
  const ordered = candidates.map((operation) => ({
    operation,
    instant: Date.parse(resolvedTransitionOf(snapshot, operation) ?? operation.requestedAt),
  }));
  ordered.sort((left, right) => right.instant - left.instant ||
    right.operation.operationId.localeCompare(left.operation.operationId));
  return ordered[0]?.operation ?? null;
}

function OperationTerminal(status: OperationStatus): boolean {
  return status === 'confirmed' || status === 'rejected' || status === 'failed' || status === 'unknown';
}

function shadowOperationOf(input: {
  readonly snapshot: WorkerSnapshot;
  readonly operation: WorkerOperation | null;
  readonly verified: BookingProofVerified | null;
  readonly refusal: Exclude<BookingProofResult, BookingProofVerified> | null;
}): { operationFacts: ShadowOperationFacts; operationCitations: AnalyticsEvidencePointer[] } {
  const { snapshot, operation, verified, refusal } = input;
  const subject = snapshot.subject;
  if (operation === null) {
    return { operationFacts: { kind: 'none' }, operationCitations: [] };
  }
  const citations = [operationCitation(operation, subject)];
  // The resolved instant comes from the captured lifecycle fact, never from the operation row:
  // `updatedAt` moves on every write, so it cannot be when the case resolved.
  const resolvedAt = resolvedTransitionOf(snapshot, operation);
  const unresolved: ShadowOperationFacts = {
    kind: 'unresolved',
    operationId: operation.operationId,
    status: operation.status as OperationStatus,
  };

  if (refusal !== null && (refusal.kind === 'no_unit' || refusal.kind === 'excluded')) {
    if (refusal.reasons.includes('rejected_attempt')) {
      return {
        operationFacts: {
          kind: 'rejected',
          operationId: operation.operationId,
          verifiedResolution: false,
        },
        operationCitations: citations,
      };
    }
    if (refusal.kind === 'excluded') {
      // The effect is contradicted or reversed: the reducer's exclusion row decides it from
      // the case facts, so the operation is reported as applied and the facts carry the rest.
      return {
        operationFacts:
          resolvedAt === null ? unresolved : appliedOperation(operation, verified, resolvedAt),
        operationCitations: citations,
      };
    }
    return { operationFacts: unresolved, operationCitations: citations };
  }

  if (operation.status === 'confirmed' && !operation.requiresReconciliation && resolvedAt !== null) {
    return {
      operationFacts: appliedOperation(operation, verified, resolvedAt),
      operationCitations: citations,
    };
  }
  return { operationFacts: unresolved, operationCitations: citations };
}

function appliedOperation(
  operation: WorkerOperation,
  verified: BookingProofVerified | null,
  resolvedAt: string,
): ShadowOperationFacts {
  const acceptedAt = operation.lastReconciledAt ??
    [...operation.attempts].reverse().find((attempt) => attempt.outcome === 'succeeded' && attempt.finishedAt !== null)?.finishedAt ??
    operation.updatedAt;
  const connector =
    operation.externalReference === null
      ? ({ kind: 'missing' } as const)
      : ({
          kind: 'success',
          reference: operation.externalReference,
          lookupId: `${operation.operationId}:${operation.attempts.length}:${
            acceptedAt
          }`,
          at: acceptedAt,
        } as const);
  const applied =
    verified === null
      ? ({ kind: 'not_applied' } as const)
      : ({
          kind: 'applied',
          appliedAt: verified.proof.verifiedAppliedAt,
          parametersDigest: verified.proof.parametersDigest,
          bookingId: verified.proof.bookingId,
          targetSlot: `${verified.proof.toSlot.date}T${verified.proof.toSlot.startTime}`,
          reference: verified.proof.reference,
        } as const);
  return {
    kind: 'resolved',
    operationId: operation.operationId,
    operationKey: operation.operationKey,
    attemptNumber: Math.max(operation.attempts.length, 1),
    resolvedAt,
    connector,
    applied,
  };
}

/** The lifecycle kinds that record a case resolution: the first one, or a later one. */
const RESOLUTION_KINDS: readonly AnalyticsLifecycleEvent['kind'][] = [
  'case_resolved',
  'case_re_resolved',
];

/**
 * When the case resolved, from the captured lifecycle fact that names this operation.
 *
 * The operation row is mutable: `updatedAt` moves on every write and `lastReconciledAt` moves
 * whenever a sweep looks again, so neither records when the case resolved. The only such
 * record is a captured `case_resolved`/`case_re_resolved` event whose evidence names this
 * operation by its own case, operation id, operation key, parameters digest, reference and
 * action. Nothing else is accepted: absent, conflicting or pre-reopen history yields `null`
 * and the caller reports the operation as unresolved rather than borrowing a clock it cannot
 * prove. A captured reopen that no strictly later captured resolution follows clears the
 * earlier instant, so the answer is `null` again.
 */
export function resolvedTransitionOf(
  snapshot: WorkerSnapshot,
  operation: WorkerOperation,
): string | null {
  const subject = snapshot.subject;
  if (subject.kind !== 'case') return null;
  const resolved = latestVisible(
    capturedLifecycleOf(snapshot, RESOLUTION_KINDS).filter((event) =>
      event.evidence.some((pointer) => pointerNamesOperation(pointer, subject.caseId, operation)),
    ),
  );
  if (resolved === undefined) return null;
  const reopened = latestVisible(capturedLifecycleOf(snapshot, ['case_reopened']));
  if (reopened !== undefined && Date.parse(resolved.effectiveAt) <= Date.parse(reopened.effectiveAt)) {
    return null;
  }
  return resolved.effectiveAt;
}

/**
 * The captured facts of this case that the snapshot could see.
 *
 * A fact is visible when the instant it took effect and the instant it became durable both
 * fall at or before the snapshot's as-of instant: a late event does not rewrite an earlier read.
 */
function capturedLifecycleOf(
  snapshot: WorkerSnapshot,
  kinds: readonly AnalyticsLifecycleEvent['kind'][],
): AnalyticsLifecycleEvent[] {
  const subject = snapshot.subject;
  if (subject.kind !== 'case') return [];
  const asOf = Date.parse(snapshot.asOf);
  return snapshot.lifecycle.filter(
    (event) =>
      kinds.includes(event.kind) &&
      event.subject.kind === 'case' &&
      event.subject.caseId === subject.caseId &&
      Date.parse(event.effectiveAt) <= asOf &&
      Date.parse(event.recordedAt) <= asOf,
  );
}

/** The newest of the captured facts, by the instant each took effect. */
function latestVisible(
  events: readonly AnalyticsLifecycleEvent[],
): AnalyticsLifecycleEvent | undefined {
  return [...events].sort(
    (left, right) => Date.parse(right.effectiveAt) - Date.parse(left.effectiveAt),
  )[0];
}

/** True when one evidence pointer names exactly this operation of this case. */
function pointerNamesOperation(
  pointer: AnalyticsEvidencePointer,
  caseId: string,
  operation: WorkerOperation,
): boolean {
  if (pointer.source !== 'operation') return false;
  if (pointer.sourceId !== operation.operationId) return false;
  if (pointer.caseId === undefined || pointer.caseId !== caseId) return false;
  if (
    pointer.sourceVersion !== operation.parametersDigest &&
    pointer.digest !== operation.parametersDigest
  ) {
    return false;
  }
  if (operation.externalReference === null) return false;
  const structured = pointer.structured;
  if (structured === undefined) return false;
  return (
    structured['operationKey'] === operation.operationKey &&
    structured['reference'] === operation.externalReference &&
    structured['action'] === operation.action
  );
}

function escalationOf(snapshot: WorkerSnapshot): ShadowCaseFacts['escalation'] {
  const transfer = snapshot.holds.find((hold) => hold.dispositionKind === 'exclude_transfer_request');
  if (transfer !== undefined) {
    return {
      kind: 'escalation',
      at: transfer.dispositionedAt ?? transfer.openedAt,
      evidence: [holdCitation(transfer.holdId, transfer.openedAt, transfer.dispositionRevision, snapshot.subject)],
    };
  }
  const handoff = snapshot.handoffs[0];
  if (handoff !== undefined) {
    return {
      kind: 'escalation',
      at: handoff.createdAt,
      evidence: [handoffCitation(handoff.handoffId, handoff.createdAt, snapshot.subject)],
    };
  }
  const recorded = snapshot.lifecycle.filter(
    (event) => event.kind === 'escalation_recorded' || event.kind === 'handoff_recorded',
  );
  if (recorded.length > 0) {
    const [first] = recorded;
    if (first !== undefined && first.subject.kind === 'case') {
      return {
        kind: 'escalation',
        at: first.effectiveAt,
        evidence: [lifecycleCitation(first.eventId, 'lifecycle_event', first.subject.caseId)],
      };
    }
  }
  // An operator holds the case but no record says why: ordinary handling and escalation are
  // indistinguishable, which is a history gap, not a clean answer.
  if (snapshot.case?.ownerKind === 'operator') return { kind: 'not_distinguishable' };
  return { kind: 'none' };
}

function badEffectOf(
  snapshot: WorkerSnapshot,
  refusal: Exclude<BookingProofResult, BookingProofVerified> | null,
): ShadowCaseFacts['badEffect'] {
  const wrong = snapshot.holds.find((hold) => hold.dispositionKind === 'exclude_wrong_effect');
  if (wrong !== undefined) {
    return {
      kind: 'confirmed_wrong',
      evidence: [holdCitation(wrong.holdId, wrong.openedAt, wrong.dispositionRevision, snapshot.subject)],
    };
  }
  const adjudicated = lifecycleOf(snapshot, 'adjudication_recorded').find((event) =>
    /wrong|unauthori[sz]ed|duplicate|revers/.test(event.reasonCode),
  );
  if (adjudicated !== undefined && adjudicated.subject.kind === 'case') {
    const kind = /revers/.test(adjudicated.reasonCode)
      ? 'reversed'
      : /duplicate/.test(adjudicated.reasonCode)
        ? 'duplicate'
        : /unauthori[sz]ed/.test(adjudicated.reasonCode)
          ? 'unauthorized'
          : 'confirmed_wrong';
    return {
      kind,
      evidence: [lifecycleCitation(adjudicated.eventId, 'lifecycle_event', adjudicated.subject.caseId)],
    };
  }
  if (refusal !== null && refusal.kind === 'excluded') {
    const kind = refusal.reasons.includes('reversed_effect')
      ? 'reversed'
      : refusal.reasons.includes('upheld_bad_resolution')
        ? 'upheld_bad_resolution'
        : refusal.reasons.includes('unauthorized_effect')
          ? 'unauthorized'
          : 'confirmed_wrong';
    return { kind, evidence: [] };
  }
  return { kind: 'none' };
}

/**
 * The captured reopen, and its re-resolution when one is safe to name.
 *
 * A reopen clears the earlier resolution: the reducer needs a *distinct* verified
 * re-resolution after it before a unit can exist again. That instant is reported only when a
 * captured `case_re_resolved` fact names a real operation of this case and falls strictly
 * after the reopen and at or before the as-of instant. An unbacked or same-instant row is not
 * evidence, so `reResolvedAt` is left out rather than guessed.
 */
function reopenOf(snapshot: WorkerSnapshot): ShadowCaseFacts['reopen'] {
  const reopened = latestVisible(capturedLifecycleOf(snapshot, ['case_reopened']));
  if (reopened === undefined) return { kind: 'none' };
  const reResolved = latestVisible(
    capturedLifecycleOf(snapshot, ['case_re_resolved']).filter(
      (event) =>
        Date.parse(event.effectiveAt) > Date.parse(reopened.effectiveAt) &&
        event.evidence.some((pointer) => pointer.source === 'operation'),
    ),
  );
  return {
    kind: 'reopened',
    at: reopened.effectiveAt,
    ...(reResolved === undefined ? {} : { reResolvedAt: reResolved.effectiveAt }),
  };
}

function disputeOf(snapshot: WorkerSnapshot): ShadowCaseFacts['dispute'] {
  const opened = lifecycleOf(snapshot, 'dispute_opened').at(-1);
  if (opened === undefined) return { kind: 'none' };
  const resolved = lifecycleOf(snapshot, 'dispute_resolved').at(-1);
  if (resolved !== undefined && Date.parse(resolved.effectiveAt) >= Date.parse(opened.effectiveAt)) {
    return { kind: 'resolved' };
  }
  return { kind: 'active' };
}

function lifecycleOf(snapshot: WorkerSnapshot, kind: string) {
  return snapshot.lifecycle.filter((event) => event.kind === kind);
}

function holdCitation(
  holdId: string,
  openedAt: string,
  revision: number,
  subject: AnalyticsSubject,
): AnalyticsEvidencePointer {
  const pointer: AnalyticsEvidencePointer = {
    source: 'resolution_hold',
    sourceId: holdId,
    sourceVersion: `${openedAt}#${revision}`,
    ...(subject.kind === 'case' ? { caseId: subject.caseId } : {}),
    structured: { state: revision === 0 ? 'open' : 'disposed', dispositionRevision: revision },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

function handoffCitation(
  handoffId: string,
  createdAt: string,
  subject: AnalyticsSubject,
): AnalyticsEvidencePointer {
  const pointer: AnalyticsEvidencePointer = {
    source: 'handoff',
    sourceId: handoffId,
    sourceVersion: createdAt,
    ...(subject.kind === 'case' ? { caseId: subject.caseId } : {}),
    structured: { recordedAt: createdAt },
  };
  assertCitationScope(pointer, subject);
  return pointer;
}

function lifecycleCitation(
  eventId: string,
  source: 'lifecycle_event',
  caseId: string,
): AnalyticsEvidencePointer {
  return {
    source,
    sourceId: eventId,
    sourceVersion: eventId,
    caseId,
    structured: { eventId },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
