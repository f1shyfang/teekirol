/**
 * Builders for the coordination tables.
 *
 * A coordination run needs a case, a consent, a run, two steps, a send intent, evidence and
 * a publication. These builders produce the documents the repositories accept, with stable
 * ids and timestamps so a test can assert exact state. Every value is synthetic.
 */
import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_PLAN_TEMPLATE,
  OUTREACH_QUESTION,
  outreachConsentDigest,
  outreachDestinationDigest,
  parametersDigest,
  type CoordinationRun,
  type CoordinationTask,
  type OutreachConsentTerms,
  type OutreachDelivery,
  type OutreachEvidence,
  type OutreachPublication,
} from '@teekirol/shared-types';

import { nextUuid } from './fixtures.js';

export const CONSENT_AT = '2026-04-02T01:00:00.000Z';
export const DISPATCH_AT = '2026-04-02T01:05:00.000Z';
export const RECEIVED_AT = '2026-04-02T02:00:00.000Z';
export const CONSENT_EXPIRES = '2026-05-01T01:00:00.000Z';
export const PROVIDER_ACCOUNT = 'mailbox.fixture.team';
export const PROVIDER_THREAD = 'thread.fixture.team.0001';
export const SESSION_BINDING = `sb:${'d1'.repeat(32)}`;
export const DESTINATION_REF = 'dest.fixture.alpha.inbox';

/** The digest of the address the fixture directory resolves `DESTINATION_REF` to. */
export const DESTINATION_DIGEST = outreachDestinationDigest({
  destinationRef: DESTINATION_REF,
  address: 'step-free@fixture.merchant.example',
});

export function coordinationTerms(overrides: Partial<OutreachConsentTerms> = {}): OutreachConsentTerms {
  return {
    templateId: OUTREACH_PLAN_TEMPLATE.templateId,
    templateVersion: OUTREACH_PLAN_TEMPLATE.version,
    questionId: OUTREACH_QUESTION.questionId,
    questionVersion: OUTREACH_QUESTION.version,
    question: OUTREACH_QUESTION.text,
    subject: OUTREACH_MESSAGE_SUBJECT,
    channel: 'email',
    purpose: 'merchant.inquiry.step-free-entry',
    directoryId: 'fixture-directory',
    directoryVersion: '2026-04-01.1',
    merchantRef: 'merchant.step-free.alpha',
    merchantDisplayName: 'Alpha Community Hall',
    merchantPrincipalRef: 'principal.merchant.alpha',
    destinationRef: DESTINATION_REF,
    destinationDigest: DESTINATION_DIGEST,
    permittedFields: ['subject', 'question', 'reply_handle'],
    policyVersion: '2.0.0',
    expiresAt: CONSENT_EXPIRES,
    ...overrides,
  };
}

export function coordinationTasks(input: {
  companyId: string;
  runId: string;
  now?: string;
  outreachTaskId?: string;
  evidenceTaskId?: string;
}): CoordinationTask[] {
  const now = input.now ?? CONSENT_AT;
  const base = {
    contractVersion: '1.0' as const,
    companyId: input.companyId,
    runId: input.runId,
    attemptCount: 0,
    leaseGeneration: 0,
    updatedAt: now,
  };
  return [
    {
      ...base,
      taskId: input.outreachTaskId ?? nextUuid(),
      stepKey: 'contact-merchant',
      role: 'outreach',
      capability: 'outreach.send',
      projection: 'task.outreach',
      dependsOn: [],
      state: 'ready',
      maxAttempts: 3,
    },
    {
      ...base,
      taskId: input.evidenceTaskId ?? nextUuid(),
      stepKey: 'interpret-reply',
      role: 'evidence',
      capability: 'evidence.interpret',
      projection: 'task.evidence',
      dependsOn: ['contact-merchant'],
      state: 'pending',
      maxAttempts: 2,
    },
  ];
}

export function coordinationRun(input: {
  companyId: string;
  caseId: string;
  runId: string;
  grantId?: string;
  requestId: string;
  now?: string;
}): CoordinationRun {
  const now = input.now ?? CONSENT_AT;
  return {
    contractVersion: '1.0',
    runId: input.runId,
    companyId: input.companyId,
    caseId: input.caseId,
    requestId: input.requestId,
    requestDigest: outreachConsentDigest(coordinationTerms()),
    templateId: OUTREACH_PLAN_TEMPLATE.templateId,
    templateVersion: OUTREACH_PLAN_TEMPLATE.version,
    status: 'running',
    revision: 1,
    deadline: CONSENT_EXPIRES,
    createdAt: now,
    updatedAt: now,
    ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
  };
}

export function deliveryIntent(input: {
  companyId: string;
  caseId: string;
  runId: string;
  taskId: string;
  grantId: string;
  proposalId: string;
  sendKey?: string;
  preparedAt?: string;
  attempt?: number;
}): OutreachDelivery {
  return {
    contractVersion: '1.0',
    intentId: nextUuid(),
    companyId: input.companyId,
    caseId: input.caseId,
    runId: input.runId,
    taskId: input.taskId,
    grantId: input.grantId,
    proposalId: input.proposalId,
    sendKey: input.sendKey ?? `outreach.send-${input.runId}`,
    consentDigest: outreachConsentDigest(coordinationTerms()),
    directoryId: 'fixture-directory',
    directoryVersion: '2026-04-01.1',
    merchantRef: 'merchant.step-free.alpha',
    destinationRef: DESTINATION_REF,
    channel: 'email',
    questionId: OUTREACH_QUESTION.questionId,
    questionVersion: OUTREACH_QUESTION.version,
    providerAccountRef: PROVIDER_ACCOUNT,
    threadRef: PROVIDER_THREAD,
    replyHandleDigest: parametersDigest({ replyHandle: 'r-fixture-handle' }),
    attempt: input.attempt ?? 1,
    maxAttempts: 3,
    state: 'prepared',
    leaseGeneration: 0,
    preparedAt: input.preparedAt ?? DISPATCH_AT,
    expiresAt: CONSENT_EXPIRES,
    requiresReconciliation: false,
  };
}

export function evidenceDocument(input: {
  companyId: string;
  caseId: string;
  runId: string;
  taskId: string;
  intentId: string;
  answer?: 'yes' | 'no' | 'unknown';
  dedupeKey?: string;
  eventId?: string;
  state?: 'accepted' | 'pending_acknowledgement';
}): Omit<OutreachEvidence, 'contractVersion'> {
  return {
    evidenceId: nextUuid(),
    companyId: input.companyId,
    caseId: input.caseId,
    runId: input.runId,
    taskId: input.taskId,
    intentId: input.intentId,
    answer: input.answer ?? 'yes',
    source: {
      kind: 'merchant_email',
      providerAccountRef: PROVIDER_ACCOUNT,
      providerEventId: input.eventId ?? 'event.fixture.0001',
      directoryId: 'fixture-directory',
      directoryVersion: '2026-04-01.1',
      merchantRef: 'merchant.step-free.alpha',
      merchantDisplayName: 'Alpha Community Hall',
      merchantPrincipalRef: 'principal.merchant.alpha',
      replyHandleDigest: parametersDigest({ replyHandle: 'r-fixture-handle' }),
      threadRef: PROVIDER_THREAD,
    },
    dedupeKey: input.dedupeKey ?? parametersDigest({ providerAccountRef: PROVIDER_ACCOUNT, eventId: input.eventId ?? 'event.fixture.0001' }),
    receivedAt: RECEIVED_AT,
    recordedAt: RECEIVED_AT,
    expiresAt: CONSENT_EXPIRES,
    state: input.state ?? 'accepted',
  };
}

export function publicationDocument(input: {
  companyId: string;
  caseId: string;
  runId: string;
  evidenceId?: string;
  outcome?: 'answered' | 'inconclusive' | 'needs_review' | 'cancelled';
  answer?: 'yes' | 'no' | 'unknown';
}): OutreachPublication {
  return {
    contractVersion: '1.0',
    publicationId: nextUuid(),
    resultId: `outreach.result-${input.runId}`,
    companyId: input.companyId,
    caseId: input.caseId,
    runId: input.runId,
    outcome: input.outcome ?? 'answered',
    ...(input.answer === undefined ? { answer: 'yes' as const } : { answer: input.answer }),
    attribution: {
      merchantRef: 'merchant.step-free.alpha',
      directoryVersion: '2026-04-01.1',
      displayName: 'Alpha Community Hall',
    },
    ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
    publishedAt: RECEIVED_AT,
  };
}
