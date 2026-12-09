import { canonicalJson, parametersDigest } from '../../src/digest.js';
import { findVerificationSecrets } from '../../src/secrets.js';

/**
 * Cross-field rules that JSON Schema alone cannot express.
 *
 * `tools/semantic.py` implements the same codes for the Python runtime; both run over
 * the same fixtures in `fixtures/v1`, so a rule cannot quietly weaken in one language.
 * The codes also appear in the fixture manifest as the expected reason for a rejection.
 */
export interface Violation {
  readonly code: string;
  readonly message: string;
}

type Doc = Record<string, unknown>;

const ESTABLISHED_ASSURANCE = new Set(['challenge_verified', 'operator_sso', 'service_attested']);
const OPERATOR_ASSURANCE = new Set(['operator_sso', 'service_attested']);
const HANDOFF_OWNING_STATUSES = new Set(['accepted', 'in_progress']);
const OPERATION_ATTEMPT_OUTCOMES: Record<string, string> = {
  confirmed: 'succeeded',
  rejected: 'rejected',
  failed: 'failed',
  unknown: 'unknown',
};

function record(value: unknown): Doc {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Doc) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isTrue(value: unknown): boolean {
  return value === true;
}

function caseOf(schema: string, document: Doc): Doc | undefined {
  if (schema === 'case') return document;
  if (schema === 'case-snapshot') return document.case ? record(document.case) : undefined;
  return undefined;
}

function proposalOf(schema: string, document: Doc): Doc | undefined {
  if (schema === 'action-proposal') return document;
  if (schema === 'case-snapshot') return document.proposal ? record(document.proposal) : undefined;
  return undefined;
}

function decisionOf(schema: string, document: Doc): Doc | undefined {
  if (schema === 'policy-decision') return document;
  if (schema === 'case-snapshot') return document.decision ? record(document.decision) : undefined;
  return undefined;
}

function approvalOf(schema: string, document: Doc): Doc | undefined {
  if (schema === 'approval') return document;
  if (schema === 'case-snapshot') return document.approval ? record(document.approval) : undefined;
  return undefined;
}

function verificationOf(schema: string, document: Doc): Doc | undefined {
  if (schema === 'verification') return document;
  if (schema === 'case-snapshot') return document.verification ? record(document.verification) : undefined;
  return undefined;
}

function handoffOf(schema: string, document: Doc): Doc | undefined {
  if (schema === 'handoff') return document;
  if (schema === 'case-snapshot') return document.handoff ? record(document.handoff) : undefined;
  return undefined;
}

function operationsOf(schema: string, document: Doc): Doc[] {
  if (schema === 'operation') return [document];
  if (schema === 'case-snapshot') return list(document.operations).map(record);
  return [];
}

function permissionsFor(actor: Doc, resourceType: string, resourceId: string): Set<string> {
  const permissions = new Set<string>();
  for (const grantValue of list(actor.authorities)) {
    const grant = record(grantValue);
    if (grant.resourceType === resourceType && grant.resourceId === resourceId) {
      for (const permission of list(grant.permissions)) permissions.add(text(permission));
    }
  }
  return permissions;
}

// -- checks ---------------------------------------------------------------

function parametersCanonicalJson(schema: string, document: Doc): string[] {
  const proposal = proposalOf(schema, document);
  if (!proposal) return [];
  try {
    canonicalJson(proposal.parameters);
  } catch (error) {
    return [(error as Error).message];
  }
  return [];
}

function parameterBinding(schema: string, document: Doc): string[] {
  const proposal = proposalOf(schema, document);
  if (!proposal) return [];
  let digest: string;
  try {
    digest = parametersDigest(proposal.parameters);
  } catch {
    return ['parameters cannot be encoded for a digest'];
  }
  const problems: string[] = [];
  if (digest !== proposal.parametersDigest) {
    problems.push('parametersDigest does not match the canonical encoding of parameters');
  }
  const confirmation = proposal.confirmation ? record(proposal.confirmation) : undefined;
  if (confirmation) {
    if (confirmation.parametersDigest !== proposal.parametersDigest) {
      problems.push('the confirmation is bound to different parameters than the proposal');
    }
    if (confirmation.proposalId !== proposal.proposalId) {
      problems.push('the confirmation belongs to a different proposal');
    }
  }
  return problems;
}

function proposalConfirmationState(schema: string, document: Doc): string[] {
  const proposal = proposalOf(schema, document);
  if (!proposal) return [];
  const hasConfirmation = proposal.confirmation !== undefined && proposal.confirmation !== null;
  const status = text(proposal.status);
  const problems: string[] = [];
  if (status === 'confirmed' && !hasConfirmation) {
    problems.push('a confirmed proposal requires its confirmation');
  }
  if (['proposed', 'awaiting_confirmation', 'superseded', 'rejected', 'expired'].includes(status) && hasConfirmation) {
    problems.push(`a proposal that is ${status} must not carry a confirmation`);
  }
  return problems;
}

function decisionBinding(schema: string, document: Doc): string[] {
  if (schema !== 'case-snapshot') return [];
  const proposal = proposalOf(schema, document);
  const decision = decisionOf(schema, document);
  const serviceCase = caseOf(schema, document);
  if (!proposal || !decision || !serviceCase) return [];
  const problems: string[] = [];
  if (decision.proposalId !== proposal.proposalId) {
    problems.push('the policy decision was recorded for a different proposal');
  }
  if (decision.action !== proposal.action) {
    problems.push('the policy decision was recorded for a different action');
  }
  if (decision.parametersDigest !== proposal.parametersDigest) {
    problems.push('the policy decision was recorded for different parameters');
  }
  if (decision.caseId !== serviceCase.caseId) {
    problems.push('the policy decision belongs to a different case');
  }
  if (decision.companyId !== serviceCase.companyId) {
    problems.push('the policy decision belongs to a different company');
  }
  return problems;
}

function approvalBinding(schema: string, document: Doc): string[] {
  if (schema !== 'case-snapshot') return [];
  const proposal = proposalOf(schema, document);
  const approval = approvalOf(schema, document);
  const serviceCase = caseOf(schema, document);
  if (!proposal || !approval || !serviceCase) return [];
  const problems: string[] = [];
  if (approval.proposalId !== proposal.proposalId) {
    problems.push('the approval was requested for a different proposal');
  }
  if (approval.parametersDigest !== proposal.parametersDigest) {
    problems.push('the approval is bound to different parameters than the proposal');
  }
  const decision = decisionOf(schema, document);
  if (decision && approval.decisionId !== decision.decisionId) {
    problems.push('the approval refers to a different policy decision');
  }
  if (approval.caseId !== serviceCase.caseId) {
    problems.push('the approval belongs to a different case');
  }
  return problems;
}

function approvalState(schema: string, document: Doc): string[] {
  const approval = approvalOf(schema, document);
  if (!approval) return [];
  const status = text(approval.status);
  const hasDecision = approval.decision !== undefined && approval.decision !== null;
  if ((status === 'approved' || status === 'rejected') && !hasDecision) {
    return [`an approval that is ${status} requires the operator decision`];
  }
  if ((status === 'pending' || status === 'expired') && hasDecision) {
    return [`an approval that is ${status} must not carry an operator decision`];
  }
  return [];
}

function approvalAuthority(schema: string, document: Doc): string[] {
  if (schema !== 'case-snapshot') return [];
  const approval = approvalOf(schema, document);
  const serviceCase = caseOf(schema, document);
  if (!approval || !serviceCase || approval.status !== 'approved') return [];
  const decidedBy = record(record(approval.decision).decidedBy);
  const actor = list(document.actors)
    .map(record)
    .find((candidate) => candidate.actorId === decidedBy.actorId);
  if (!actor) return ['the approving operator is not recorded on the case'];
  const problems: string[] = [];
  if (actor.kind !== 'operator') problems.push('the approval was given by an actor who is not an operator');
  if (!OPERATOR_ASSURANCE.has(text(actor.identityAssurance))) {
    problems.push('the approving operator is not authenticated by SSO or a service identity');
  }
  const permissions = new Set([
    ...permissionsFor(actor, 'case', text(serviceCase.caseId)),
    ...permissionsFor(actor, 'company', text(actor.companyId)),
  ]);
  if (!permissions.has('approve')) problems.push('the approving operator has no approval authority');
  const requiredRole = text(record(approval.requirement).approverRole);
  if (requiredRole !== '' && decidedBy.role !== requiredRole) {
    problems.push('the approving operator does not hold the required role');
  }
  return problems;
}

function policyOutcomeConsistency(schema: string, document: Doc): string[] {
  const decision = decisionOf(schema, document);
  if (!decision) return [];
  const outcome = text(decision.outcome);
  const conflicts = list(decision.conflicts);
  const requirement = decision.approvalRequirement;
  const problems: string[] = [];
  if (outcome === 'review') {
    if (conflicts.length === 0) problems.push('a review outcome requires at least one recorded conflict');
  } else if (conflicts.length > 0) {
    problems.push(`conflicts must not be recorded for the ${outcome} outcome`);
  }
  if (outcome === 'require_approval' && requirement === undefined) {
    problems.push('a require_approval outcome requires an approval requirement');
  }
  if (['allow', 'deny', 'review'].includes(outcome) && requirement !== undefined) {
    problems.push(`an approval requirement must not be recorded for the ${outcome} outcome`);
  }
  return problems;
}

function operationOutcomeConsistency(schema: string, document: Doc): string[] {
  const problems: string[] = [];
  for (const operation of operationsOf(schema, document)) {
    const status = text(operation.status);
    const reference = text(operation.externalReference);
    const requiresReconciliation = isTrue(operation.requiresReconciliation);
    const label = text(operation.operationKey) || 'operation';
    if (status === 'confirmed') {
      if (reference === '') problems.push(`${label}: a confirmed write requires the backend reference`);
      if (requiresReconciliation) problems.push(`${label}: a confirmed write does not require reconciliation`);
    }
    if (status === 'rejected' || status === 'failed') {
      if (reference !== '') problems.push(`${label}: a ${status} write must not report a backend reference`);
      if (requiresReconciliation) problems.push(`${label}: a ${status} write does not require reconciliation`);
    }
    if (status === 'unknown' && !requiresReconciliation) {
      problems.push(`${label}: an unknown outcome must require reconciliation`);
    }
    if (operation.statusDetail === 'timeout_after_write' && !requiresReconciliation) {
      problems.push(`${label}: a timeout after the write may have applied it, so it must be reconciled`);
    }
    const expected = OPERATION_ATTEMPT_OUTCOMES[status];
    const attempts = list(operation.attempts).map(record);
    if (expected !== undefined && attempts.length > 0 && attempts[attempts.length - 1].outcome !== expected) {
      problems.push(`${label}: the last attempt outcome does not match the operation status ${status}`);
    }
  }
  const serviceCase = caseOf(schema, document);
  if (serviceCase) {
    for (const pendingValue of list(serviceCase.pendingActions)) {
      const pending = record(pendingValue);
      if (pending.status === 'unknown' && !isTrue(pending.requiresReconciliation)) {
        problems.push('case.pendingActions: an unknown outcome must require reconciliation');
      }
      if (['confirmed', 'rejected', 'failed'].includes(text(pending.status)) && isTrue(pending.requiresReconciliation)) {
        problems.push('case.pendingActions: a settled outcome does not require reconciliation');
      }
    }
  }
  return problems;
}

function idempotentOperationKey(schema: string, document: Doc): string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const operation of operationsOf(schema, document)) {
    const key = text(operation.operationKey);
    const label = key || 'operation';
    if (keys.has(key)) problems.push(`${label}: the same operation key is used by more than one operation`);
    keys.add(key);
    const operationId = text(operation.operationId);
    if (ids.has(operationId)) problems.push(`${label}: the same operation id is recorded twice`);
    ids.add(operationId);
    const attempts = list(operation.attempts).map(record);
    const numbers = attempts.map((attempt) => attempt.attemptNumber);
    const expectedNumbers = attempts.map((_, index) => index + 1);
    if (JSON.stringify(numbers) !== JSON.stringify(expectedNumbers)) {
      problems.push(`${label}: attempt numbers must run 1..n in order`);
    }
    for (const attempt of attempts) {
      if (attempt.operationKey !== key) problems.push(`${label}: every attempt must reuse the operation key`);
    }
  }
  return problems;
}

function verificationFreshness(schema: string, document: Doc): string[] {
  const verification = verificationOf(schema, document);
  if (!verification) return [];
  const problems: string[] = [];
  const attempts = record(verification.attempts);
  if (Number(attempts.used ?? 0) > Number(attempts.limit ?? 0)) {
    problems.push('verification: more attempts were used than allowed');
  }
  if (verification.status === 'succeeded') {
    const completed = text(verification.completedAt);
    if (completed === '') {
      problems.push('verification: a succeeded verification requires completedAt');
    } else if (completed > text(verification.expiresAt)) {
      problems.push('verification: completedAt is after expiresAt');
    }
  }
  if (schema === 'case-snapshot') {
    const serviceCase = caseOf(schema, document);
    const operations = operationsOf(schema, document);
    if (serviceCase && record(serviceCase.verification).verificationId !== verification.verificationId) {
      problems.push('verification: the case points at a different verification');
    }
    if (operations.length > 0) {
      if (verification.status !== 'succeeded') {
        problems.push('verification: a write may not be dispatched on a verification that did not succeed');
      }
      const actions = list(record(verification.scope).actions);
      for (const operation of operations) {
        if (text(operation.requestedAt) > text(verification.expiresAt)) {
          problems.push('verification: the operation was requested after the verification expired');
        }
        if (!actions.includes(operation.action)) {
          problems.push('verification: the verification does not cover this action');
        }
      }
    }
  }
  return problems;
}

function handoffPausesAutomation(schema: string, document: Doc): string[] {
  const handoff = handoffOf(schema, document);
  if (!handoff) return [];
  const problems: string[] = [];
  const status = text(handoff.status);
  if (HANDOFF_OWNING_STATUSES.has(status) && !isTrue(handoff.automationPaused)) {
    problems.push('handoff: an owned handoff must pause automated writes');
  }
  if (schema === 'case-snapshot' && HANDOFF_OWNING_STATUSES.has(status)) {
    const owner = record(record(document.case).owner);
    if (owner.kind !== 'operator') {
      problems.push('handoff: the operator handoff requires the case to be operator owned');
    }
    if (!isTrue(owner.automationPaused)) problems.push('handoff: the case must report automation as paused');
  }
  return problems;
}

function caseChannelContinuity(schema: string, document: Doc): string[] {
  const serviceCase = caseOf(schema, document);
  if (!serviceCase) return [];
  const problems: string[] = [];
  const participants = list(serviceCase.participants).map(record);
  for (const participant of participants) {
    if (participant.role === 'customer' && participant.actorId !== undefined) {
      const hasVerification = participant.verificationId !== undefined;
      const hasTimestamp = participant.verifiedAt !== undefined;
      if (hasVerification !== hasTimestamp) {
        problems.push('case: a customer participant needs both verificationId and verifiedAt');
      }
    }
  }
  const verifiedChannels = new Map<string, unknown>();
  for (const participant of participants) {
    if (participant.verificationId === undefined) continue;
    const address = record(participant.channelAddress);
    verifiedChannels.set(`${text(address.channel)}:${text(address.address)}`, participant.verificationId);
  }
  for (const linkedValue of list(serviceCase.linkedChannels)) {
    const linked = record(linkedValue);
    const address = record(linked.channelAddress);
    const key = `${text(address.channel)}:${text(address.address)}`;
    if (!verifiedChannels.has(key)) {
      problems.push('case: a channel may only be linked through a verified participant');
    } else if (verifiedChannels.get(key) !== linked.verificationId) {
      problems.push('case: the linked channel cites a different verification');
    }
  }
  return problems;
}

function caseOwnerExclusive(schema: string, document: Doc): string[] {
  const serviceCase = caseOf(schema, document);
  if (!serviceCase) return [];
  const owner = record(serviceCase.owner);
  const problems: string[] = [];
  if (owner.kind === 'operator') {
    if (owner.ownerId === undefined) problems.push('case: an operator owner requires the operator id');
    if (owner.claimedAt === undefined) problems.push('case: an operator owner requires the claim time');
    if (!isTrue(owner.automationPaused)) {
      problems.push('case: automation must be paused while an operator owns the case');
    }
  }
  if (owner.kind === 'automation' && owner.ownerId !== undefined) {
    problems.push('case: an automated case has no operator owner');
  }
  return problems;
}

function forbiddenVerificationSecrets(_schema: string, document: Doc): string[] {
  return findVerificationSecrets(document).map((path) => `verification secrets must not be recorded at ${path}`);
}

function actorAuthorityScope(schema: string, document: Doc): string[] {
  if (schema !== 'case-snapshot') return [];
  const proposal = proposalOf(schema, document);
  const serviceCase = caseOf(schema, document);
  if (!proposal || !serviceCase) return [];
  const confirmation = proposal.confirmation ? record(proposal.confirmation) : undefined;
  if (!confirmation) return [];
  const confirmedBy = record(confirmation.confirmedBy);
  const actor = list(document.actors)
    .map(record)
    .find((candidate) => candidate.actorId === confirmedBy.actorId);
  if (!actor) return ['authority: the confirming actor is not recorded on the case'];
  const problems: string[] = [];
  if (actor.kind !== confirmedBy.kind) {
    problems.push('authority: the confirming actor kind does not match the actor record');
  }
  if (!ESTABLISHED_ASSURANCE.has(text(actor.identityAssurance))) {
    problems.push('authority: the confirming actor identity is not established');
  }
  const verification = verificationOf(schema, document);
  if (verification) {
    const scope = record(verification.scope);
    const permissions = permissionsFor(actor, text(scope.resourceType), text(scope.resourceId));
    if (!permissions.has('write') && !permissionsFor(actor, 'case', text(serviceCase.caseId)).has('write')) {
      problems.push('authority: the confirming actor may not write to the verified resource');
    }
  }
  return problems;
}

function connectorRequestShape(_schema: string, document: Doc): string[] {
  const operation = text(document.operation);
  const problems: string[] = [];
  if ((operation === 'execute' || operation === 'lookup') && document.operationKey === undefined) {
    problems.push('connector-request: execute and lookup require the operation key');
  }
  if (operation === 'execute') {
    for (const field of ['operationId', 'action', 'parametersDigest']) {
      if (document[field] === undefined) problems.push(`connector-request: execute requires ${field}`);
    }
  }
  if (operation === 'lookup' && document.operationId === undefined) {
    problems.push('connector-request: lookup requires the operation id');
  }
  if (operation === 'read' && document.parametersDigest !== undefined) {
    problems.push('connector-request: a read carries no parameter digest');
  }
  return problems;
}

function connectorResponseConsistency(_schema: string, document: Doc): string[] {
  const status = text(document.status);
  const operation = text(document.operation);
  const error = document.error === undefined ? undefined : record(document.error);
  const lookup = document.lookup === undefined ? undefined : record(document.lookup);
  const problems: string[] = [];
  if (status === 'ok' && error) problems.push('connector-response: a successful call must not carry an error');
  if (['rejected', 'failed', 'unknown'].includes(status) && !error) {
    problems.push(`connector-response: a ${status} call must explain the error`);
  }
  if (status === 'unknown' && error && isTrue(error.retryable)) {
    problems.push('connector-response: an unknown outcome is resolved by lookup, never by a retry');
  }
  if (status === 'ok' && operation === 'execute' && text(document.externalReference) === '') {
    problems.push('connector-response: a successful write must report the backend reference');
  }
  if (status === 'ok' && operation === 'lookup' && !lookup) {
    problems.push('connector-response: a lookup call must report the lookup result');
  }
  if (lookup) {
    if (isTrue(lookup.found) && lookup.status === 'confirmed' && text(lookup.externalReference) === '') {
      problems.push('connector-response: a confirmed lookup must report the backend reference');
    }
    if (!isTrue(lookup.found) && lookup.externalReference !== undefined) {
      problems.push('connector-response: an operation that was not found has no reference');
    }
  }
  return problems;
}

function uniqueChannelDelivery(_schema: string, document: Doc): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const messageValue of list(document.messages)) {
    const message = record(messageValue);
    const delivery = record(message.delivery);
    const key = `${text(delivery.channel)}:${text(record(message.from).address)}:${text(delivery.deliveryId)}`;
    if (seen.has(key)) problems.push(`batch: duplicate delivery ${text(delivery.deliveryId)} on ${text(delivery.channel)}`);
    seen.add(key);
  }
  return problems;
}

interface Check {
  readonly code: string;
  readonly schemas: readonly string[];
  readonly run: (schema: string, document: Doc) => string[];
}

export const CHECKS: readonly Check[] = [
  { code: 'parameters_canonical_json', schemas: ['action-proposal', 'case-snapshot'], run: parametersCanonicalJson },
  { code: 'parameter_binding', schemas: ['action-proposal', 'case-snapshot'], run: parameterBinding },
  { code: 'proposal_confirmation_state', schemas: ['action-proposal', 'case-snapshot'], run: proposalConfirmationState },
  { code: 'decision_binding', schemas: ['case-snapshot'], run: decisionBinding },
  { code: 'approval_binding', schemas: ['case-snapshot'], run: approvalBinding },
  { code: 'approval_state', schemas: ['approval', 'case-snapshot'], run: approvalState },
  { code: 'approval_authority', schemas: ['case-snapshot'], run: approvalAuthority },
  { code: 'policy_outcome_consistency', schemas: ['policy-decision', 'case-snapshot'], run: policyOutcomeConsistency },
  { code: 'operation_outcome_consistency', schemas: ['operation', 'case-snapshot'], run: operationOutcomeConsistency },
  { code: 'idempotent_operation_key', schemas: ['operation', 'case-snapshot'], run: idempotentOperationKey },
  { code: 'verification_freshness', schemas: ['verification', 'case-snapshot'], run: verificationFreshness },
  { code: 'handoff_pauses_automation', schemas: ['handoff', 'case-snapshot'], run: handoffPausesAutomation },
  { code: 'case_channel_continuity', schemas: ['case', 'case-snapshot'], run: caseChannelContinuity },
  { code: 'case_owner_exclusive', schemas: ['case', 'case-snapshot'], run: caseOwnerExclusive },
  { code: 'forbidden_verification_secrets', schemas: [], run: forbiddenVerificationSecrets },
  { code: 'actor_authority_scope', schemas: ['case-snapshot'], run: actorAuthorityScope },
  { code: 'connector_request_shape', schemas: ['connector-request'], run: connectorRequestShape },
  { code: 'connector_response_consistency', schemas: ['connector-response'], run: connectorResponseConsistency },
  { code: 'unique_channel_delivery', schemas: ['inbound-message-batch'], run: uniqueChannelDelivery },
];

/** Apply every applicable check and return the violations found. */
export function runChecks(schema: string, document: Doc): Violation[] {
  const violations: Violation[] = [];
  for (const check of CHECKS) {
    if (check.schemas.length > 0 && !check.schemas.includes(schema)) continue;
    for (const message of check.run(schema, document)) {
      violations.push({ code: check.code, message });
    }
  }
  return violations;
}
