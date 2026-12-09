/**
 * PostgreSQL suite for the Team of Agents coordination tables.
 *
 * Every test runs against a real database (`TEST_DATABASE_URL`) because the guarantees
 * under test are database guarantees: composite tenant foreign keys, unique logical keys,
 * conditional claim updates, a fenced lease generation, a narrowed send claim and an
 * append-only audit trigger. The oracles are the stored rows and the database's own
 * refusals, not the shape of the SQL that produced them.
 *
 * The documents are built from the published contracts and the one frozen plan template
 * (`outreach.merchant-question/1.0.0`), so the suite exercises the same two fixed steps the
 * coordinator instantiates: `contact-merchant`, then `interpret-reply`. Nothing here reaches
 * an external service or uses a non-synthetic value.
 *
 * Several tests repeat a write *inside one interactive transaction*, because the spec
 * records consent, the run, its tasks and the first audit event in one transaction: a
 * repository that caught a unique violation and read afterwards would leave the transaction
 * aborted. These tests are the regression for that.
 */
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

import type { Prisma } from '@prisma/client';
import {
  CONTRACT_VERSION,
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_PLAN_TEMPLATE,
  OUTREACH_QUESTION,
  outreachConsentDigest,
  parametersDigest,
  type CoordinationAuditEvent,
  type CoordinationAuditKind,
  type CoordinationRun,
  type CoordinationRunStatus,
  type CoordinationTask,
  type OutreachAnswer,
  type OutreachConsent,
  type OutreachConsentTerms,
  type OutreachDelivery,
  type OutreachDeliveryState,
  type OutreachEvidence,
  type OutreachInboxEvent,
  type OutreachPublication,
  type OutreachPublicationOutcome,
} from '@teekirol/shared-types';

import { COMPANY_A, COMPANY_B, errorCode, freshHarness, type Harness } from '../support/harness.js';
import { nextUuid } from '../support/fixtures.js';
import { seedOpenBookingCase } from '../support/seed.js';
import {
  DESTINATION_DIGEST,
  DESTINATION_REF,
  PROVIDER_ACCOUNT,
  PROVIDER_THREAD,
  RECEIVED_AT,
  SESSION_BINDING,
} from '../support/coordination.js';

const RUN_CREATED_AT = '2026-04-02T01:09:00.000Z';
const RUN_DEADLINE = '2026-04-03T01:10:00.000Z';
const PROPOSED_AT = '2026-04-02T01:10:00.000Z';
const CONSENTED_AT = '2026-04-02T01:12:00.000Z';
const PREPARED_AT = '2026-04-02T01:13:00.000Z';
const CLAIMED_AT = '2026-04-02T01:14:00.000Z';
const ANSWERED_AT = '2026-04-02T02:40:05.000Z';
const CONSENT_EXPIRES_AT = '2026-04-03T01:10:00.000Z';
const REQUEST_DIGEST = `sha256:${'b2'.repeat(32)}`;
const OTHER_REQUEST_DIGEST = `sha256:${'b3'.repeat(32)}`;
const REPLY_HANDLE_DIGEST = `sha256:${'c3'.repeat(32)}`;
const PAYLOAD_DIGEST = `sha256:${'a1'.repeat(32)}`;
const CUSTOMER_ACTOR_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const MERCHANT_PRINCIPAL = 'principal.merchant.alpha';

/** The fixed directory release the consent terms freeze. */
const DIRECTORY = {
  directoryId: 'fixture-directory',
  directoryVersion: '2026-04-01.1',
  merchantRef: 'merchant.step-free.alpha',
  merchantDisplayName: 'Alpha Community Hall',
  merchantPrincipalRef: MERCHANT_PRINCIPAL,
  destinationRef: DESTINATION_REF,
  destinationDigest: DESTINATION_DIGEST,
} as const;

/** The two steps of the frozen template, by key, in claim order. */
const [OUTREACH_STEP, EVIDENCE_STEP] = OUTREACH_PLAN_TEMPLATE.tasks;

function consentTerms(overrides: Partial<OutreachConsentTerms> = {}): OutreachConsentTerms {
  return {
    templateId: OUTREACH_PLAN_TEMPLATE.templateId,
    templateVersion: OUTREACH_PLAN_TEMPLATE.version,
    questionId: OUTREACH_QUESTION.questionId,
    questionVersion: OUTREACH_QUESTION.version,
    question: OUTREACH_QUESTION.text,
    subject: OUTREACH_MESSAGE_SUBJECT,
    channel: 'email',
    purpose: 'merchant.inquiry.step-free-entry',
    permittedFields: ['subject', 'question', 'reply_handle'],
    policyVersion: '2.0.0',
    expiresAt: CONSENT_EXPIRES_AT,
    ...DIRECTORY,
    ...overrides,
  };
}

/** The digest of the terms this suite proposes; a dispatch must still match it. */
const CONSENT_DIGEST = outreachConsentDigest(consentTerms());

interface BuildRunInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId?: string;
  readonly requestId?: string;
  readonly requestDigest?: string;
  readonly status?: CoordinationRunStatus;
  readonly deadline?: string;
}

function buildRun(input: BuildRunInput): CoordinationRun {
  const runId = input.runId ?? nextUuid();
  return {
    contractVersion: CONTRACT_VERSION,
    runId,
    companyId: input.companyId,
    caseId: input.caseId,
    requestId: input.requestId ?? `coordination.request.${runId.slice(-8)}`,
    requestDigest: input.requestDigest ?? REQUEST_DIGEST,
    templateId: OUTREACH_PLAN_TEMPLATE.templateId,
    templateVersion: OUTREACH_PLAN_TEMPLATE.version,
    status: input.status ?? 'running',
    revision: 1,
    deadline: input.deadline ?? RUN_DEADLINE,
    createdAt: RUN_CREATED_AT,
    updatedAt: RUN_CREATED_AT,
  };
}

/** Both template steps are runnable; only the declared dependency fences the second. */
function buildTasks(run: CoordinationRun): CoordinationTask[] {
  return OUTREACH_PLAN_TEMPLATE.tasks.map((step) => ({
    contractVersion: CONTRACT_VERSION,
    taskId: nextUuid(),
    companyId: run.companyId,
    runId: run.runId,
    stepKey: step.stepKey,
    role: step.role,
    capability: step.capability,
    projection: step.projection,
    dependsOn: [...step.dependsOn],
    state: 'ready' as const,
    attemptCount: 0,
    maxAttempts: step.maxAttempts,
    leaseGeneration: 0,
    updatedAt: run.createdAt,
  }));
}

interface BuildDeliveryInput {
  readonly run: CoordinationRun;
  readonly caseId: string;
  readonly taskId: string;
  readonly intentId?: string;
  readonly sendKey?: string;
  readonly grantId?: string;
  readonly proposalId?: string;
  readonly consentDigest?: string;
  readonly state?: OutreachDeliveryState;
  readonly attempt?: number;
}

function buildDelivery(input: BuildDeliveryInput): OutreachDelivery {
  const intentId = input.intentId ?? nextUuid();
  return {
    contractVersion: CONTRACT_VERSION,
    intentId,
    companyId: input.run.companyId,
    caseId: input.caseId,
    runId: input.run.runId,
    taskId: input.taskId,
    grantId: input.grantId ?? nextUuid(),
    proposalId: input.proposalId ?? nextUuid(),
    sendKey: input.sendKey ?? `outreach.send-${intentId.slice(-8)}`,
    consentDigest: input.consentDigest ?? CONSENT_DIGEST,
    directoryId: DIRECTORY.directoryId,
    directoryVersion: DIRECTORY.directoryVersion,
    merchantRef: DIRECTORY.merchantRef,
    destinationRef: DIRECTORY.destinationRef,
    channel: 'email',
    questionId: OUTREACH_QUESTION.questionId,
    questionVersion: OUTREACH_QUESTION.version,
    providerAccountRef: PROVIDER_ACCOUNT,
    threadRef: PROVIDER_THREAD,
    replyHandleDigest: REPLY_HANDLE_DIGEST,
    attempt: input.attempt ?? 1,
    maxAttempts: 3,
    state: input.state ?? 'prepared',
    leaseGeneration: 0,
    preparedAt: PREPARED_AT,
    expiresAt: CONSENT_EXPIRES_AT,
    requiresReconciliation: false,
  };
}

function buildEvidence(input: {
  readonly run: CoordinationRun;
  readonly caseId: string;
  readonly taskId: string;
  readonly intentId: string;
  readonly answer: OutreachAnswer;
  readonly dedupeKey?: string;
  readonly providerEventId?: string;
}): Omit<OutreachEvidence, 'contractVersion'> {
  const evidenceId = nextUuid();
  const providerEventId = input.providerEventId ?? `event.fixture.${evidenceId.slice(-8)}`;
  return {
    evidenceId,
    companyId: input.run.companyId,
    caseId: input.caseId,
    runId: input.run.runId,
    taskId: input.taskId,
    intentId: input.intentId,
    answer: input.answer,
    source: {
      kind: 'merchant_email',
      providerAccountRef: PROVIDER_ACCOUNT,
      providerEventId,
      directoryId: DIRECTORY.directoryId,
      directoryVersion: DIRECTORY.directoryVersion,
      merchantRef: DIRECTORY.merchantRef,
      merchantDisplayName: DIRECTORY.merchantDisplayName,
      merchantPrincipalRef: MERCHANT_PRINCIPAL,
      replyHandleDigest: REPLY_HANDLE_DIGEST,
      threadRef: PROVIDER_THREAD,
    },
    dedupeKey: input.dedupeKey ?? parametersDigest({ providerAccountRef: PROVIDER_ACCOUNT, eventId: providerEventId }),
    receivedAt: ANSWERED_AT,
    recordedAt: ANSWERED_AT,
    expiresAt: CONSENT_EXPIRES_AT,
    state: 'pending_acknowledgement',
  };
}

function buildInboxEvent(input: {
  readonly intentId?: string;
  readonly evidenceId?: string;
  readonly eventId?: string;
  readonly payloadDigest?: string;
}): Omit<OutreachInboxEvent, 'contractVersion'> {
  return {
    companyId: COMPANY_A,
    providerAccountRef: PROVIDER_ACCOUNT,
    eventId: input.eventId ?? `event.fixture.${randomUUID()}`,
    receivedAt: ANSWERED_AT,
    payloadDigest: input.payloadDigest ?? PAYLOAD_DIGEST,
    replyHandleDigest: REPLY_HANDLE_DIGEST,
    merchantPrincipalRef: MERCHANT_PRINCIPAL,
    threadRef: PROVIDER_THREAD,
    state: 'recorded',
    recordedAt: ANSWERED_AT,
    ...(input.intentId === undefined ? {} : { intentId: input.intentId }),
    ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
  };
}

function buildPublication(input: {
  readonly run: CoordinationRun;
  readonly caseId: string;
  readonly outcome: OutreachPublicationOutcome;
  readonly publicationId?: string;
  readonly resultId?: string;
  readonly answer?: OutreachAnswer;
  readonly evidenceId?: string;
  readonly reason?: string;
}): OutreachPublication {
  const publicationId = input.publicationId ?? nextUuid();
  return {
    contractVersion: CONTRACT_VERSION,
    publicationId,
    resultId: input.resultId ?? `outreach.result-${input.run.runId}`,
    companyId: input.run.companyId,
    caseId: input.caseId,
    runId: input.run.runId,
    outcome: input.outcome,
    ...(input.answer === undefined ? {} : { answer: input.answer }),
    ...(input.outcome === 'answered'
      ? {
          attribution: {
            merchantRef: DIRECTORY.merchantRef,
            directoryVersion: DIRECTORY.directoryVersion,
            displayName: DIRECTORY.merchantDisplayName,
          },
        }
      : {}),
    ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    publishedAt: ANSWERED_AT,
  };
}

function buildAuditEvent(input: {
  readonly caseId: string;
  readonly kind: CoordinationAuditKind;
  readonly runId?: string;
  readonly taskId?: string;
  readonly occurredAt?: string;
  readonly consentDigest?: string;
  readonly eventId?: string;
}): CoordinationAuditEvent {
  return {
    contractVersion: CONTRACT_VERSION,
    eventId: input.eventId ?? randomUUID(),
    companyId: COMPANY_A,
    caseId: input.caseId,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    occurredAt: input.occurredAt ?? RUN_CREATED_AT,
    kind: input.kind,
    actorKind: 'service',
    ...(input.consentDigest === undefined ? {} : { consentDigest: input.consentDigest }),
    reason: `coordination.${input.kind}`,
  };
}

function runRow(run: CoordinationRun): Prisma.CoordinationRunUncheckedCreateInput {
  return {
    runId: run.runId,
    companyId: run.companyId,
    caseId: run.caseId,
    requestId: run.requestId,
    requestDigest: run.requestDigest,
    templateId: run.templateId,
    templateVersion: run.templateVersion,
    status: run.status,
    revision: run.revision,
    deadline: new Date(run.deadline),
    createdAt: new Date(run.createdAt),
    updatedAt: new Date(run.updatedAt),
    grantId: run.grantId ?? null,
    publicationId: run.publicationId ?? null,
  };
}

function publicationRow(publication: OutreachPublication): Prisma.OutreachPublicationUncheckedCreateInput {
  return {
    publicationId: publication.publicationId,
    resultId: publication.resultId,
    companyId: publication.companyId,
    caseId: publication.caseId,
    runId: publication.runId,
    outcome: publication.outcome,
    answer: publication.answer ?? null,
    attributionMerchantRef: publication.attribution?.merchantRef ?? null,
    attributionDirectoryVersion: publication.attribution?.directoryVersion ?? null,
    attributionDisplayName: publication.attribution?.displayName ?? null,
    evidenceId: publication.evidenceId ?? null,
    reason: publication.reason ?? null,
    publishedAt: new Date(publication.publishedAt),
  };
}

interface SeededRun {
  readonly caseId: string;
  readonly verificationId: string;
  readonly run: CoordinationRun;
  readonly tasks: readonly CoordinationTask[];
}

/** A second run on an existing case: the same case can hold several initiating requests. */
async function addRun(
  harness: Harness,
  input: {
    readonly caseId: string;
    readonly companyId?: string;
    readonly requestDigest?: string;
    readonly requestId?: string;
    readonly status?: CoordinationRunStatus;
  },
): Promise<{ readonly run: CoordinationRun; readonly tasks: readonly CoordinationTask[] }> {
  const companyId = input.companyId ?? COMPANY_A;
  const run = buildRun({
    companyId,
    caseId: input.caseId,
    ...(input.requestDigest === undefined ? {} : { requestDigest: input.requestDigest }),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.status === undefined ? {} : { status: input.status }),
  });
  const tasks = buildTasks(run);
  await harness.store.transaction(companyId, (scope) =>
    scope.coordination.runs.insert({ companyId, run, tasks }),
  );
  return { run, tasks };
}

/** A second, open case in the same company, for scope-mismatch tests. */
async function addCase(harness: Harness, sourceCaseId: string, caseId: string): Promise<void> {
  await harness.store.transaction(COMPANY_A, async (scope) => {
    const base = await scope.cases.findById(COMPANY_A, sourceCaseId);
    assert.ok(base !== null);
    await scope.cases.insert({
      ...base,
      caseId,
      request: { ...base.request, summary: 'A second booking chat' },
      // Participants are addressed by their own id, so a copy needs fresh ones.
      participants: base.participants.map((participant) => ({ ...participant, participantId: nextUuid() })),
    });
  });
}

/** A verified customer with an open, automation-owned case, plus one run and its two steps. */
async function seedRun(harness: Harness, companyId: string = COMPANY_A): Promise<SeededRun> {
  const snapshot = await seedOpenBookingCase(harness.store, companyId);
  const added = await addRun(harness, { caseId: snapshot.case.caseId, companyId });
  return {
    caseId: snapshot.case.caseId,
    verificationId: snapshot.case.verification.verificationId,
    run: added.run,
    tasks: added.tasks,
  };
}

/** The customer's affirmative action: one proposal, then the grant for the same digest. */
async function grantConsent(
  harness: Harness,
  input: { readonly caseId: string; readonly verificationId: string },
): Promise<{ readonly proposalId: string; readonly consentDigest: string; readonly consent: OutreachConsent }> {
  const terms = consentTerms();
  const consentDigest = outreachConsentDigest(terms);
  const proposalId = nextUuid();
  const requestId = `coordination.request.${proposalId.slice(-8)}`;

  const granted = await harness.store.transaction(COMPANY_A, async (scope) => {
    await scope.coordination.consents.recordProposal({
      companyId: COMPANY_A,
      caseId: input.caseId,
      proposalId,
      requestId,
      terms,
      consentDigest,
      proposedAt: PROPOSED_AT,
    });
    return scope.coordination.consents.recordConsent({
      companyId: COMPANY_A,
      proposalId,
      consentDigest,
      actorId: CUSTOMER_ACTOR_ID,
      sessionBinding: SESSION_BINDING,
      verificationId: input.verificationId,
      consentedAt: CONSENTED_AT,
    });
  });

  if (granted.kind !== 'recorded') {
    throw new Error(`the consent fixture could not be granted: ${granted.kind}`);
  }
  return { proposalId, consentDigest, consent: granted.consent };
}

test('a run freezes the two declared steps and reads back the plan the contracts publish', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);

    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.listForRun(COMPANY_A, seeded.run.runId),
    );
    assert.deepEqual(stored.map((task) => task.stepKey), [OUTREACH_STEP!.stepKey, EVIDENCE_STEP!.stepKey]);

    const [outreach, evidence] = stored;
    assert.ok(outreach !== undefined && evidence !== undefined);
    assert.equal(outreach.role, 'outreach');
    assert.equal(outreach.capability, 'outreach.send');
    assert.equal(outreach.projection, 'task.outreach');
    assert.deepEqual(outreach.dependsOn, []);
    assert.equal(evidence.role, 'evidence');
    assert.equal(evidence.capability, 'evidence.interpret');
    assert.equal(evidence.projection, 'task.evidence');
    assert.deepEqual(evidence.dependsOn, [OUTREACH_STEP!.stepKey]);

    const byRequest = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.runs.findByRequest(COMPANY_A, seeded.caseId, seeded.run.requestId),
    );
    assert.deepEqual(byRequest, seeded.run);

    const latest = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.runs.findLatestForCase(COMPANY_A, seeded.caseId),
    );
    assert.deepEqual(latest, seeded.run);
  } finally {
    await harness.close();
  }
});

test('a repeated initiating request resolves to the stored run inside one transaction', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);

    // A restart replays the same request with the same plan in one transaction; the run is
    // already stored, so the write must resolve to it and leave the transaction usable.
    const resolved = await harness.store.transaction(COMPANY_A, async (scope) => {
      const run = await scope.coordination.runs.insert({
        companyId: COMPANY_A,
        run: seeded.run,
        tasks: seeded.tasks,
      });
      await scope.coordination.audit.append(
        buildAuditEvent({ caseId: seeded.caseId, kind: 'run_created', runId: seeded.run.runId }),
      );
      return run;
    });

    assert.deepEqual(resolved, seeded.run);
    assert.equal(await harness.prisma.coordinationRun.count({ where: { companyId: COMPANY_A } }), 1);
    assert.equal(
      await harness.prisma.coordinationTask.count({ where: { companyId: COMPANY_A, runId: seeded.run.runId } }),
      2,
    );
  } finally {
    await harness.close();
  }
});

test('the same request id with different parameters is a conflict, not a second run', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const reused = buildRun({
      companyId: COMPANY_A,
      caseId: seeded.caseId,
      requestId: seeded.run.requestId,
      requestDigest: OTHER_REQUEST_DIGEST,
    });

    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.runs.insert({ companyId: COMPANY_A, run: reused, tasks: buildTasks(reused) }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    assert.equal(await harness.prisma.coordinationRun.count({ where: { companyId: COMPANY_A } }), 1);
  } finally {
    await harness.close();
  }
});

test('the same request id on another case is a separate run, keyed by company, case and request', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const secondCaseId = '9f9e9d9c-1111-4222-8333-444455556666';
    await addCase(harness, seeded.caseId, secondCaseId);

    const run = buildRun({ companyId: COMPANY_A, caseId: secondCaseId, requestId: seeded.run.requestId });
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.runs.insert({ companyId: COMPANY_A, run, tasks: buildTasks(run) }),
    );
    assert.equal(await harness.prisma.coordinationRun.count({ where: { companyId: COMPANY_A } }), 2);
  } finally {
    await harness.close();
  }
});

test('two workers claiming the same step produce one claim and one already_claimed', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const claim = (claimedBy: string) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.tasks.claim({
          companyId: COMPANY_A,
          runId: seeded.run.runId,
          stepKey: OUTREACH_STEP!.stepKey,
          claimedBy,
          claimedAt: CLAIMED_AT,
          leaseMs: 60_000,
        }),
      );

    const outcomes = await Promise.all([claim('worker.outreach.1'), claim('worker.outreach.2')]);
    assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['already_claimed', 'claimed']);

    const winner = outcomes.find((outcome) => outcome.kind === 'claimed');
    assert.ok(winner !== undefined && winner.kind === 'claimed');
    assert.equal(winner.task.state, 'claimed');
    assert.equal(winner.task.attemptCount, 1);
    assert.equal(winner.task.leaseGeneration, 1);
    assert.equal(winner.task.claimToken, winner.claimToken);
    assert.equal(winner.claimExpiresAt, '2026-04-02T01:15:00.000Z');

    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.findById(COMPANY_A, winner.task.taskId),
    );
    assert.ok(stored !== null);
    assert.equal(stored.claimToken, winner.claimToken);
    assert.equal(stored.leaseGeneration, 1);
  } finally {
    await harness.close();
  }
});

test('a dependent step waits for its dependency and a spent claim cannot complete it twice', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const claim = (stepKey: string, claimedBy: string) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.tasks.claim({
          companyId: COMPANY_A,
          runId: seeded.run.runId,
          stepKey,
          claimedBy,
          claimedAt: CLAIMED_AT,
          leaseMs: 60_000,
        }),
      );

    const blocked = await claim(EVIDENCE_STEP!.stepKey, 'worker.evidence');
    assert.equal(blocked.kind, 'not_ready');

    const outreach = await claim(OUTREACH_STEP!.stepKey, 'worker.outreach');
    assert.ok(outreach.kind === 'claimed');
    if (outreach.kind !== 'claimed') return;

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: outreach.task.taskId,
        claimToken: outreach.claimToken,
        leaseGeneration: outreach.task.leaseGeneration,
        updatedAt: '2026-04-02T01:14:30.000Z',
      }),
    );
    assert.equal(completed.kind, 'recorded');
    if (completed.kind !== 'recorded') return;
    assert.equal(completed.task.state, 'completed');
    assert.equal(completed.task.claimToken, undefined);
    assert.equal(completed.task.nextEligibleAt, undefined);

    const replayed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: outreach.task.taskId,
        claimToken: outreach.claimToken,
        leaseGeneration: outreach.task.leaseGeneration,
        updatedAt: '2026-04-02T01:14:40.000Z',
      }),
    );
    assert.equal(replayed.kind, 'fenced', 'a spent claim cannot complete the step twice');

    const evidence = await claim(EVIDENCE_STEP!.stepKey, 'worker.evidence');
    assert.ok(evidence.kind === 'claimed', 'completing the dependency releases the dependent step');
    if (evidence.kind !== 'claimed') return;

    const wrongWorker = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: evidence.task.taskId,
        claimToken: outreach.claimToken,
        leaseGeneration: outreach.task.leaseGeneration,
        updatedAt: '2026-04-02T01:14:50.000Z',
      }),
    );
    assert.equal(wrongWorker.kind, 'fenced', 'another step lease token cannot close this step');
  } finally {
    await harness.close();
  }
});

test('an expired task lease lets another worker take over and fences both stale writes', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const claim = (claimedBy: string, claimedAt: string, leaseMs: number) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.tasks.claim({
          companyId: COMPANY_A,
          runId: seeded.run.runId,
          stepKey: OUTREACH_STEP!.stepKey,
          claimedBy,
          claimedAt,
          leaseMs,
        }),
      );

    const first = await claim('worker.outreach.1', CLAIMED_AT, 30_000);
    assert.ok(first.kind === 'claimed');
    if (first.kind !== 'claimed') return;
    assert.equal(first.claimExpiresAt, '2026-04-02T01:14:30.000Z');

    const early = await claim('worker.outreach.2', '2026-04-02T01:14:10.000Z', 30_000);
    assert.equal(early.kind, 'already_claimed', 'a live lease is honoured');

    const takeover = await claim('worker.outreach.3', '2026-04-02T01:14:45.000Z', 30_000);
    assert.ok(takeover.kind === 'claimed', 'an expired lease is reclaimable');
    if (takeover.kind !== 'claimed') return;
    assert.equal(takeover.task.attemptCount, 2);
    assert.equal(takeover.task.leaseGeneration, 2);

    const stale = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: first.task.taskId,
        claimToken: first.claimToken,
        leaseGeneration: first.task.leaseGeneration,
        updatedAt: '2026-04-02T01:14:50.000Z',
      }),
    );
    assert.equal(stale.kind, 'fenced', 'the worker that lost its lease cannot write a result');

    // The winner's own lease has expired by the time it writes: the write is fenced too.
    const expiredWinner = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: takeover.task.taskId,
        claimToken: takeover.claimToken,
        leaseGeneration: takeover.task.leaseGeneration,
        updatedAt: '2026-04-02T01:16:00.000Z',
      }),
    );
    assert.equal(expiredWinner.kind, 'fenced', 'a result after the lease expired is not accepted');

    const inLease = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: takeover.task.taskId,
        claimToken: takeover.claimToken,
        leaseGeneration: takeover.task.leaseGeneration,
        updatedAt: '2026-04-02T01:15:00.000Z',
      }),
    );
    assert.equal(inLease.kind, 'recorded');
  } finally {
    await harness.close();
  }
});

test('a step whose declared dependency row is missing cannot be claimed', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    // Remove the dependency so the graph the task declares is wider than the run.
    await harness.prisma.coordinationTask.deleteMany({
      where: { companyId: COMPANY_A, runId: seeded.run.runId, stepKey: OUTREACH_STEP!.stepKey },
    });

    const claim = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.claim({
        companyId: COMPANY_A,
        runId: seeded.run.runId,
        stepKey: EVIDENCE_STEP!.stepKey,
        claimedBy: 'worker.evidence',
        claimedAt: CLAIMED_AT,
        leaseMs: 60_000,
      }),
    );
    assert.equal(claim.kind, 'not_ready', 'a missing dependency is not a satisfied one');
  } finally {
    await harness.close();
  }
});

test('a claim is refused once the run deadline passed or the case left automation', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const claim = (claimedAt: string) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.tasks.claim({
          companyId: COMPANY_A,
          runId: seeded.run.runId,
          stepKey: OUTREACH_STEP!.stepKey,
          claimedBy: 'worker.outreach',
          claimedAt,
          leaseMs: 60_000,
        }),
      );

    const late = await claim('2026-04-04T00:00:00.000Z');
    assert.equal(late.kind, 'not_ready', 'a run past its deadline claims no step');

    await harness.prisma.serviceCase.updateMany({
      where: { companyId: COMPANY_A, caseId: seeded.caseId },
      data: { ownerKind: 'operator', automationPaused: true },
    });
    const owned = await claim(CLAIMED_AT);
    assert.equal(owned.kind, 'not_ready', 'an operator-owned case claims no step');

    await harness.prisma.serviceCase.updateMany({
      where: { companyId: COMPANY_A, caseId: seeded.caseId },
      data: { ownerKind: 'automation', automationPaused: false },
    });
    await harness.prisma.handoffRecord.create({
      data: {
        handoffId: nextUuid(),
        companyId: COMPANY_A,
        caseId: seeded.caseId,
        createdAt: new Date(CLAIMED_AT),
        reason: 'customer_request',
        status: 'accepted',
        requestedByKind: 'customer',
        summaryRequest: 'the customer asked for an adviser',
        summaryVerificationStatus: 'succeeded',
        summaryAttemptedOperationIds: [],
        summaryNextStep: 'an adviser reviews the inquiry',
        automationPaused: true,
        acceptedAt: new Date(CLAIMED_AT),
      },
    });
    const handedOff = await claim(CLAIMED_AT);
    assert.equal(handedOff.kind, 'not_ready', 'an accepted handoff claims no step');
  } finally {
    await harness.close();
  }
});

test('consent is granted once and a changed destination cannot reuse the approval', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const first = await grantConsent(harness, seeded);
    assert.equal(first.consent.status, 'active');
    assert.equal(first.consent.consentedAt, CONSENTED_AT);
    assert.equal(first.consent.grantedBy?.actorId, CUSTOMER_ACTOR_ID);
    assert.equal(first.consent.sessionBinding, SESSION_BINDING);
    assert.deepEqual(first.consent.terms, consentTerms());

    const again = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.consents.recordConsent({
        companyId: COMPANY_A,
        proposalId: first.proposalId,
        consentDigest: first.consentDigest,
        actorId: CUSTOMER_ACTOR_ID,
        sessionBinding: SESSION_BINDING,
        verificationId: seeded.verificationId,
        consentedAt: '2026-04-02T01:20:00.000Z',
      }),
    );
    assert.equal(again.kind, 'already_consented', 'two tabs cannot grant twice');
    if (again.kind !== 'already_consented') return;
    assert.equal(again.consent.consentedAt, CONSENTED_AT, 'the first consent instant is preserved');
    assert.equal(await harness.prisma.outreachConsent.count({ where: { companyId: COMPANY_A } }), 1);

    // A different destination is different terms: the old digest no longer approves it.
    const moved = consentTerms({
      merchantRef: 'merchant.step-free.beta',
      merchantDisplayName: 'Beta Studio',
      destinationRef: 'dest.fixture.beta.inbox',
      destinationDigest: parametersDigest({
        destinationRef: 'dest.fixture.beta.inbox',
        address: 'beta@fixture.merchant.example',
      }),
    });
    const movedProposalId = nextUuid();
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.consents.recordProposal({
        companyId: COMPANY_A,
        caseId: seeded.caseId,
        proposalId: movedProposalId,
        requestId: `coordination.request.${movedProposalId.slice(-8)}`,
        terms: moved,
        consentDigest: outreachConsentDigest(moved),
        proposedAt: PROPOSED_AT,
      }),
    );

    const mismatched = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.consents.recordConsent({
        companyId: COMPANY_A,
        proposalId: movedProposalId,
        consentDigest: first.consentDigest,
        actorId: CUSTOMER_ACTOR_ID,
        sessionBinding: SESSION_BINDING,
        verificationId: seeded.verificationId,
        consentedAt: CONSENTED_AT,
      }),
    );
    assert.equal(mismatched.kind, 'digest_mismatch');
    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.consents.findByProposal(COMPANY_A, movedProposalId),
    );
    assert.equal(stored?.status, 'proposed', 'a stale digest never grants the moved proposal');
  } finally {
    await harness.close();
  }
});

test('a repeated proposal write resolves inside one transaction and a reused key is a conflict', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const terms = consentTerms();
    const proposalId = nextUuid();
    const requestId = `coordination.request.${proposalId.slice(-8)}`;

    const stored = await harness.store.transaction(COMPANY_A, async (scope) => {
      const proposal = await scope.coordination.consents.recordProposal({
        companyId: COMPANY_A,
        caseId: seeded.caseId,
        proposalId,
        requestId,
        terms,
        consentDigest: CONSENT_DIGEST,
        proposedAt: PROPOSED_AT,
      });
      // The same step re-run in one transaction must resolve to the proposal it wrote.
      const replay = await scope.coordination.consents.recordProposal({
        companyId: COMPANY_A,
        caseId: seeded.caseId,
        proposalId,
        requestId,
        terms,
        consentDigest: CONSENT_DIGEST,
        proposedAt: PROPOSED_AT,
      });
      assert.deepEqual(replay, proposal);
      await scope.coordination.audit.append(
        buildAuditEvent({
          caseId: seeded.caseId,
          kind: 'run_proposed',
          occurredAt: PROPOSED_AT,
          consentDigest: CONSENT_DIGEST,
        }),
      );
      return replay;
    });
    assert.equal(stored.proposalId, proposalId);
    assert.equal(stored.requestId, requestId);

    const moved = consentTerms({ destinationRef: 'dest.fixture.beta.inbox' });
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.consents.recordProposal({
            companyId: COMPANY_A,
            caseId: seeded.caseId,
            proposalId: nextUuid(),
            requestId,
            terms: moved,
            consentDigest: outreachConsentDigest(moved),
            proposedAt: PROPOSED_AT,
          }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );

    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.consents.recordProposal({
            companyId: COMPANY_A,
            caseId: seeded.caseId,
            proposalId,
            requestId: `coordination.request.${nextUuid().slice(-8)}`,
            terms: moved,
            consentDigest: outreachConsentDigest(moved),
            proposedAt: PROPOSED_AT,
          }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    assert.equal(await harness.prisma.outreachConsent.count({ where: { companyId: COMPANY_A } }), 1);
  } finally {
    await harness.close();
  }
});

test('one run holds one logical send, one key and one intent per send key', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });

    // The gated send intent is written before I/O; a replayed step in one transaction must
    // resolve to it rather than write a second send record.
    const stored = await harness.store.transaction(COMPANY_A, async (scope) => {
      const first = await scope.coordination.deliveries.prepare(intent);
      const replay = await scope.coordination.deliveries.prepare(intent);
      assert.deepEqual(replay, first);
      return replay;
    });
    assert.equal(stored.intentId, intent.intentId);
    assert.equal(stored.providerAccountRef, PROVIDER_ACCOUNT);
    assert.equal(stored.threadRef, PROVIDER_THREAD);

    const forked = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await assert.rejects(
      () => harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(forked)),
      (error: unknown) => errorCode(error) === 'conflict',
    );

    const second = await addRun(harness, { caseId: seeded.caseId });
    const reusedKey = buildDelivery({
      run: second.run,
      caseId: seeded.caseId,
      taskId: second.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
      sendKey: stored.sendKey,
    });
    await assert.rejects(
      () => harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(reusedKey)),
      (error: unknown) => errorCode(error) === 'conflict',
    );

    assert.equal(await harness.prisma.outreachDelivery.count({ where: { companyId: COMPANY_A } }), 1);
  } finally {
    await harness.close();
  }
});

test('two dispatchers claim one prepared send and no stale lease can record a result', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));

    const claim = (claimedBy: string) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.deliveries.claim({
          companyId: COMPANY_A,
          intentId: intent.intentId,
          claimedBy,
          claimedAt: CLAIMED_AT,
          leaseMs: 60_000,
          consentDigest: grant.consentDigest,
        }),
      );

    const outcomes = await Promise.all([claim('worker.outreach.1'), claim('worker.outreach.2')]);
    assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['already_claimed', 'claimed']);

    const winner = outcomes.find((outcome) => outcome.kind === 'claimed');
    assert.ok(winner !== undefined && winner.kind === 'claimed');
    assert.equal(winner.intent.state, 'in_flight');
    assert.equal(winner.intent.attempt, 1);
    assert.equal(winner.intent.leaseGeneration, 1);
    assert.equal(winner.intent.claimToken, winner.claimToken);

    const fenced = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.recordResult({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimToken: nextUuid(),
        leaseGeneration: winner.intent.leaseGeneration,
        state: 'accepted',
        recordedAt: ANSWERED_AT,
        requiresReconciliation: false,
      }),
    );
    assert.equal(fenced.kind, 'fenced', 'only the lease holder may record the provider result');

    // The winner's lease expired before it wrote: the write is fenced as well.
    const expired = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.recordResult({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimToken: winner.claimToken,
        leaseGeneration: winner.intent.leaseGeneration,
        state: 'accepted',
        recordedAt: '2026-04-02T01:20:00.000Z',
        requiresReconciliation: false,
      }),
    );
    assert.equal(expired.kind, 'fenced', 'a result after the lease expired is not accepted');

    const recorded = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.recordResult({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimToken: winner.claimToken,
        leaseGeneration: winner.intent.leaseGeneration,
        state: 'accepted',
        recordedAt: '2026-04-02T01:14:30.000Z',
        providerReceiptRef: 'receipt.fixture.0001',
        requiresReconciliation: false,
      }),
    );
    assert.equal(recorded.kind, 'recorded');
    if (recorded.kind !== 'recorded') return;
    assert.equal(recorded.intent.state, 'accepted');
    assert.equal(recorded.intent.claimToken, undefined);

    const late = await claim('worker.outreach.3');
    assert.equal(late.kind, 'already_sent');
  } finally {
    await harness.close();
  }
});

test('an in-flight send is reconciled by its key and never claimed again', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));

    const first = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.claim({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimedBy: 'worker.outreach.1',
        claimedAt: CLAIMED_AT,
        leaseMs: 30_000,
        consentDigest: grant.consentDigest,
      }),
    );
    assert.equal(first.kind, 'claimed');

    // The lease expired while the send may have left: a second claim must not resend.
    const reclaim = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.claim({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimedBy: 'worker.outreach.2',
        claimedAt: '2026-04-02T01:20:00.000Z',
        leaseMs: 30_000,
        consentDigest: grant.consentDigest,
      }),
    );
    assert.equal(reclaim.kind, 'requires_reconciliation');

    // The lookup proves it left; reconciliation records it without a claim, without fresh
    // consent and without spending another attempt.
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.consents.revoke({
        companyId: COMPANY_A,
        proposalId: grant.proposalId,
        revokedAt: '2026-04-02T01:21:00.000Z',
        reason: 'the customer withdrew permission after the send',
      }),
    );

    const staleGeneration = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.reconcile({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        expectedLeaseGeneration: 99,
        state: 'accepted',
        recordedAt: '2026-04-02T01:22:00.000Z',
        providerReceiptRef: 'receipt.fixture.0002',
      }),
    );
    assert.equal(staleGeneration.kind, 'fenced', 'another generation cannot speak for this send');

    const reconciled = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.reconcile({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        expectedLeaseGeneration: 1,
        state: 'accepted',
        recordedAt: '2026-04-02T01:22:00.000Z',
        providerReceiptRef: 'receipt.fixture.0002',
      }),
    );
    assert.equal(reconciled.kind, 'recorded');
    if (reconciled.kind !== 'recorded') return;
    assert.equal(reconciled.intent.state, 'accepted');
    assert.equal(reconciled.intent.attempt, 1, 'reconciliation is not another attempt');
    assert.equal(reconciled.intent.acknowledgedAt, '2026-04-02T01:22:00.000Z');
  } finally {
    await harness.close();
  }
});

test('a revoked grant, a changed digest or a cancelled run blocks the send before any claim', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));

    const claim = (consentDigest: string) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.deliveries.claim({
          companyId: COMPANY_A,
          intentId: intent.intentId,
          claimedBy: 'worker.outreach.1',
          claimedAt: CLAIMED_AT,
          leaseMs: 60_000,
          consentDigest,
        }),
      );

    const changedPolicyDigest = outreachConsentDigest(consentTerms({ policyVersion: '2.1.0' }));
    assert.notEqual(changedPolicyDigest, grant.consentDigest);
    const changedTerms = await claim(changedPolicyDigest);
    assert.equal(changedTerms.kind, 'blocked');
    if (changedTerms.kind !== 'blocked') return;
    assert.equal(changedTerms.reason, 'digest_mismatch');

    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.consents.revoke({
        companyId: COMPANY_A,
        proposalId: grant.proposalId,
        revokedAt: '2026-04-02T01:16:00.000Z',
        reason: 'the customer withdrew permission',
      }),
    );
    const blocked = await claim(grant.consentDigest);
    assert.equal(blocked.kind, 'blocked');
    if (blocked.kind !== 'blocked') return;
    assert.equal(blocked.reason, 'consent_revoked');

    // A cancelled run is not a send either, even with an active grant of its own.
    const second = await addRun(harness, { caseId: seeded.caseId, status: 'cancelled' });
    const grant2 = await grantConsent(harness, seeded);
    const cancelledIntent = buildDelivery({
      run: second.run,
      caseId: seeded.caseId,
      taskId: second.tasks[0]!.taskId,
      grantId: grant2.consent.grantId,
      proposalId: grant2.proposalId,
      consentDigest: grant2.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(cancelledIntent));
    const cancelledRun = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.claim({
        companyId: COMPANY_A,
        intentId: cancelledIntent.intentId,
        claimedBy: 'worker.outreach.1',
        claimedAt: CLAIMED_AT,
        leaseMs: 60_000,
        consentDigest: grant2.consentDigest,
      }),
    );
    assert.equal(cancelledRun.kind, 'blocked');

    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.findById(COMPANY_A, intent.intentId),
    );
    assert.equal(stored?.state, 'prepared', 'a blocked claim leaves the intent as it was');
    assert.equal(stored?.attempt, 1);
    assert.equal(stored?.claimToken, undefined);
  } finally {
    await harness.close();
  }
});

test('an unreconciled send and a spent attempt budget are never claimable', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
      attempt: 3,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));

    // Attempt 3 of 3 was spent on a proven-absent send: another attempt would exceed the bound.
    await harness.prisma.outreachDelivery.updateMany({
      where: { companyId: COMPANY_A, intentId: intent.intentId },
      data: { state: 'failed', requiresReconciliation: false },
    });
    const exhausted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.claim({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimedBy: 'worker.outreach.1',
        claimedAt: CLAIMED_AT,
        leaseMs: 60_000,
        consentDigest: grant.consentDigest,
      }),
    );
    assert.equal(exhausted.kind, 'blocked');
    if (exhausted.kind !== 'blocked') return;
    assert.equal(exhausted.reason, 'attempts_exhausted');

    // An intent that needs reconciliation never becomes a send, whatever its attempts say.
    await harness.prisma.outreachDelivery.updateMany({
      where: { companyId: COMPANY_A, intentId: intent.intentId },
      data: { state: 'review', requiresReconciliation: true, attempt: 1 },
    });
    const unreconciled = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.deliveries.claim({
        companyId: COMPANY_A,
        intentId: intent.intentId,
        claimedBy: 'worker.outreach.1',
        claimedAt: CLAIMED_AT,
        leaseMs: 60_000,
        consentDigest: grant.consentDigest,
      }),
    );
    assert.equal(unreconciled.kind, 'requires_reconciliation');
  } finally {
    await harness.close();
  }
});

test('a reply that beats the receipt is held, deduplicated and never overwritten', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));

    const event = buildInboxEvent({});
    const firstEvent = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordInboxEvent({ companyId: COMPANY_A, event }),
    );
    assert.equal(firstEvent.kind, 'recorded');
    const replayedEvent = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordInboxEvent({ companyId: COMPANY_A, event }),
    );
    assert.equal(replayedEvent.kind, 'duplicate', 'a replayed callback cannot create a second answer');

    // The same event id with another payload is an altered event, not a duplicate.
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.evidence.recordInboxEvent({
            companyId: COMPANY_A,
            event: { ...event, payloadDigest: `sha256:${'d4'.repeat(32)}` },
          }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );

    const answer = buildEvidence({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[1]!.taskId,
      intentId: intent.intentId,
      answer: 'yes',
      providerEventId: event.eventId,
    });
    const recorded = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordEvidence({ companyId: COMPANY_A, evidence: answer }),
    );
    assert.equal(recorded.kind, 'recorded');
    if (recorded.kind !== 'recorded') return;
    assert.equal(recorded.evidence.state, 'pending_acknowledgement', 'the send has no receipt yet');

    const replay = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordEvidence({ companyId: COMPANY_A, evidence: answer }),
    );
    assert.equal(replay.kind, 'duplicate');
    if (replay.kind !== 'duplicate') return;
    assert.equal(replay.evidence.evidenceId, recorded.evidence.evidenceId);

    const contradictory = buildEvidence({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[1]!.taskId,
      intentId: intent.intentId,
      answer: 'no',
    });
    const conflict = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordEvidence({ companyId: COMPANY_A, evidence: contradictory }),
    );
    assert.equal(conflict.kind, 'conflict');
    if (conflict.kind !== 'conflict') return;
    assert.equal(conflict.evidence.state, 'conflicting');

    const held = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidence.evidenceId,
        acceptedAt: '2026-04-02T02:45:00.000Z',
      }),
    );
    assert.equal(held, null, 'evidence stays held until the delivery is acknowledged');

    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.linkInboxEvent({
        companyId: COMPANY_A,
        providerAccountRef: event.providerAccountRef,
        eventId: event.eventId,
        intentId: intent.intentId,
        evidenceId: recorded.evidence.evidenceId,
        state: 'attached',
      }),
    );
    const linked = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordInboxEvent({ companyId: COMPANY_A, event }),
    );
    assert.equal(linked.kind, 'duplicate');
    assert.equal(linked.event.state, 'attached');
    assert.equal(linked.event.evidenceId, recorded.evidence.evidenceId);

    const forRun = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.listForRun(COMPANY_A, seeded.run.runId),
    );
    assert.deepEqual(forRun.map((item) => item.answer), ['yes', 'no'], 'the first answer is not overwritten');
  } finally {
    await harness.close();
  }
});

test('an answer that arrives after the run closed is quarantined, not accepted', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));
    await harness.prisma.coordinationRun.updateMany({
      where: { companyId: COMPANY_A, runId: seeded.run.runId },
      data: { status: 'cancelled' },
    });

    const recorded = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordEvidence({
        companyId: COMPANY_A,
        evidence: buildEvidence({
          run: seeded.run,
          caseId: seeded.caseId,
          taskId: seeded.tasks[1]!.taskId,
          intentId: intent.intentId,
          answer: 'yes',
        }),
      }),
    );
    assert.equal(recorded.kind, 'recorded');
    if (recorded.kind !== 'recorded') return;
    assert.equal(recorded.evidence.state, 'quarantined', 'a closed inquiry keeps its outcome');

    const accepted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidence.evidenceId,
        acceptedAt: RECEIVED_AT,
      }),
    );
    assert.equal(accepted, null, 'quarantined evidence is never promoted by an acknowledgement');
    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.findById(COMPANY_A, recorded.evidence.evidenceId),
    );
    assert.equal(stored?.state, 'quarantined', 'the closed inquiry keeps its quarantine');
  } finally {
    await harness.close();
  }
});

test('publication is written once per run and result id, and a terminal run is never reopened', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const publication = buildPublication({
      run: seeded.run,
      caseId: seeded.caseId,
      outcome: 'answered',
      answer: 'yes',
    });

    const first = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.publications.publish(publication),
    );
    assert.equal(first.kind, 'published');

    const replay = await harness.store.transaction(COMPANY_A, async (scope) => {
      const second = await scope.coordination.publications.publish(publication);
      await scope.coordination.audit.append(
        buildAuditEvent({
          caseId: seeded.caseId,
          kind: 'publication_recorded',
          runId: seeded.run.runId,
          occurredAt: ANSWERED_AT,
        }),
      );
      return second;
    });
    assert.equal(replay.kind, 'already_published');
    if (replay.kind !== 'already_published') return;
    assert.equal(replay.publication.publicationId, publication.publicationId);

    const changed = buildPublication({
      run: seeded.run,
      caseId: seeded.caseId,
      outcome: 'needs_review',
      reason: 'a different join result',
    });
    await assert.rejects(
      () => harness.store.transaction(COMPANY_A, (scope) => scope.coordination.publications.publish(changed)),
      (error: unknown) => errorCode(error) === 'conflict',
    );

    // A second run may not reuse the first run's result id.
    const secondRun = await addRun(harness, { caseId: seeded.caseId });
    const sameResult = buildPublication({
      run: secondRun.run,
      caseId: seeded.caseId,
      outcome: 'answered',
      answer: 'yes',
      resultId: publication.resultId,
    });
    await assert.rejects(
      () => harness.prisma.outreachPublication.create({ data: publicationRow(sameResult) }),
      (error: unknown) => errorCode(error) === 'P2002',
    );
    assert.equal(await harness.prisma.outreachPublication.count({ where: { companyId: COMPANY_A } }), 1);

    // A terminal run cannot be moved again, so a late join cannot reopen the inquiry.
    const reopened = await harness.store
      .transaction(COMPANY_A, (scope) =>
        scope.coordination.runs.transition({
          companyId: COMPANY_A,
          runId: seeded.run.runId,
          expectedStatus: ['answered'],
          expectedRevision: 1,
          status: 'running',
          updatedAt: ANSWERED_AT,
        }),
      )
      .then(
        () => 'moved',
        (error: unknown) => errorCode(error),
      );
    assert.equal(reopened, 'contract_violation');
  } finally {
    await harness.close();
  }
});

test('the coordination audit is append-only and ordered per run', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const created = buildAuditEvent({
      caseId: seeded.caseId,
      kind: 'run_created',
      runId: seeded.run.runId,
      occurredAt: RUN_CREATED_AT,
    });
    const granted = buildAuditEvent({
      caseId: seeded.caseId,
      kind: 'consent_granted',
      runId: seeded.run.runId,
      occurredAt: PROPOSED_AT,
      consentDigest: CONSENT_DIGEST,
    });
    const claimed = buildAuditEvent({
      caseId: seeded.caseId,
      kind: 'task_claimed',
      runId: seeded.run.runId,
      taskId: seeded.tasks[0]!.taskId,
      occurredAt: CLAIMED_AT,
    });

    const hasMutation = await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.coordination.audit.append(granted);
      await scope.coordination.audit.append(created);
      await scope.coordination.audit.append(claimed);
      const audit: object = scope.coordination.audit;
      return { update: 'update' in audit, remove: 'delete' in audit };
    });
    assert.deepEqual(hasMutation, { update: false, remove: false }, 'the audit exposes no update or delete');

    const events = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.audit.listForRun(COMPANY_A, seeded.run.runId),
    );
    assert.deepEqual(events.map((event) => event.kind), ['run_created', 'consent_granted', 'task_claimed']);
    assert.deepEqual(events[1]?.consentDigest, CONSENT_DIGEST);

    await assert.rejects(
      () =>
        harness.prisma.coordinationAuditEvent.updateMany({
          where: { companyId: COMPANY_A, eventId: created.eventId },
          data: { reason: 'rewritten history' },
        }),
      (error: unknown) => /append-only/i.test(String((error as Error).message)),
    );
    await assert.rejects(
      () =>
        harness.prisma.coordinationAuditEvent.deleteMany({
          where: { companyId: COMPANY_A, runId: seeded.run.runId },
        }),
      (error: unknown) => /append-only/i.test(String((error as Error).message)),
    );
    assert.equal(
      await harness.prisma.coordinationAuditEvent.count({ where: { companyId: COMPANY_A, runId: seeded.run.runId } }),
      3,
    );
  } finally {
    await harness.close();
  }
});

test('coordination rows stay inside their tenant and cross-scope bindings are refused', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });

    const other = await harness.store.transaction(COMPANY_B, async (scope) => ({
      run: await scope.coordination.runs.findById(COMPANY_B, seeded.run.runId),
      byRequest: await scope.coordination.runs.findByRequest(COMPANY_B, seeded.caseId, seeded.run.requestId),
      latest: await scope.coordination.runs.findLatestForCase(COMPANY_B, seeded.caseId),
      tasks: await scope.coordination.tasks.listForRun(COMPANY_B, seeded.run.runId),
      consent: await scope.coordination.consents.findByProposal(COMPANY_B, grant.proposalId),
      intent: await scope.coordination.deliveries.findById(COMPANY_B, intent.intentId),
      publication: await scope.coordination.publications.findForRun(COMPANY_B, seeded.run.runId),
      audit: await scope.coordination.audit.listForRun(COMPANY_B, seeded.run.runId),
      caseState: await scope.coordination.cases.gateState(COMPANY_B, seeded.caseId),
      lock: await scope.coordination.cases.lock(COMPANY_B, seeded.caseId),
      claim: await scope.coordination.tasks.claim({
        companyId: COMPANY_B,
        runId: seeded.run.runId,
        stepKey: OUTREACH_STEP!.stepKey,
        claimedBy: 'worker.other-tenant',
        claimedAt: CLAIMED_AT,
        leaseMs: 60_000,
      }),
    }));
    assert.deepEqual(other, {
      run: null,
      byRequest: null,
      latest: null,
      tasks: [],
      consent: null,
      intent: null,
      publication: null,
      audit: [],
      caseState: null,
      lock: null,
      claim: { kind: 'not_found' },
    });

    // A write that names another tenant is refused before it can touch a row.
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_B, (scope) =>
          scope.coordination.runs.insert({ companyId: COMPANY_A, run: seeded.run, tasks: seeded.tasks }),
        ),
      (error: unknown) => errorCode(error) === 'company_scope',
    );

    // The database refuses to bind a run to a case the company does not own.
    const foreign = buildRun({ companyId: COMPANY_B, caseId: seeded.caseId });
    await assert.rejects(
      () => harness.prisma.coordinationRun.create({ data: runRow(foreign) }),
      (error: unknown) => errorCode(error) === 'P2003',
    );
    assert.equal(await harness.prisma.coordinationRun.count({ where: { companyId: COMPANY_B } }), 0);
  } finally {
    await harness.close();
  }
});

test('a run refuses steps from another run, another company or an undeclared graph', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);

    // A step from another run of the same case.
    const other = await addRun(harness, { caseId: seeded.caseId });
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.runs.insert({
            companyId: COMPANY_A,
            run: buildRun({ companyId: COMPANY_A, caseId: seeded.caseId }),
            tasks: other.tasks,
          }),
        ),
      (error: unknown) => errorCode(error) === 'contract_violation',
    );

    // A step that claims another company is never rewritten to this one.
    const companyMismatch = seeded.tasks.map((task) => ({ ...task, companyId: COMPANY_B }));
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.runs.insert({
            companyId: COMPANY_A,
            run: buildRun({ companyId: COMPANY_A, caseId: seeded.caseId }),
            tasks: companyMismatch,
          }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );

    // Exactly the declared steps: a run cannot freeze an undeclared third step.
    const widened = [...seeded.tasks, { ...seeded.tasks[0]!, taskId: nextUuid(), stepKey: 'third-step' }];
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.coordination.runs.insert({
            companyId: COMPANY_A,
            run: buildRun({ companyId: COMPANY_A, caseId: seeded.caseId }),
            tasks: widened,
          }),
        ),
      (error: unknown) => errorCode(error) === 'contract_violation',
    );

    assert.equal(await harness.prisma.coordinationRun.count({ where: { companyId: COMPANY_A } }), 2);
    assert.equal(await harness.prisma.coordinationTask.count({ where: { companyId: COMPANY_A } }), 4);
  } finally {
    await harness.close();
  }
});

test('the database refuses a send intent bound to another run or another case', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const second = await addRun(harness, { caseId: seeded.caseId });

    // The step belongs to another run of the same case, so the intent would attribute one
    // run's send to another run's step.
    const crossed = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: second.tasks[0]!.taskId,
    });
    const crossedOutcome = await harness.store
      .transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(crossed))
      .then(
        () => 'prepared',
        (error: unknown) => errorCode(error),
      );
    assert.notEqual(crossedOutcome, 'prepared', 'a step from another run cannot carry this send');

    // The intent names another case than its run, so the composite scope disagrees.
    const otherCaseId = '5a5a5a5a-1111-4222-8333-444455556666';
    await addCase(harness, seeded.caseId, otherCaseId);
    const crossCase = buildDelivery({
      run: seeded.run,
      caseId: otherCaseId,
      taskId: seeded.tasks[0]!.taskId,
    });
    const crossCaseOutcome = await harness.store
      .transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(crossCase))
      .then(
        () => 'prepared',
        (error: unknown) => errorCode(error),
      );
    assert.notEqual(crossCaseOutcome, 'prepared', 'a send cannot cross the run’s case');

    assert.equal(await harness.prisma.outreachDelivery.count({ where: { companyId: COMPANY_A } }), 0);
  } finally {
    await harness.close();
  }
});

test('evidence past its retention window is purged while the publication keeps the answer', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: seeded.run,
      caseId: seeded.caseId,
      taskId: seeded.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));
    await harness.prisma.outreachDelivery.updateMany({
      where: { companyId: COMPANY_A, intentId: intent.intentId },
      data: { state: 'accepted', acknowledgedAt: new Date(RECEIVED_AT) },
    });

    const recorded = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.recordEvidence({
        companyId: COMPANY_A,
        evidence: buildEvidence({
          run: seeded.run,
          caseId: seeded.caseId,
          taskId: seeded.tasks[1]!.taskId,
          intentId: intent.intentId,
          answer: 'yes',
        }),
      }),
    );
    assert.equal(recorded.kind, 'recorded');
    if (recorded.kind !== 'recorded') return;
    assert.equal(recorded.evidence.state, 'accepted');

    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.publications.publish(
        buildPublication({
          run: seeded.run,
          caseId: seeded.caseId,
          outcome: 'answered',
          answer: 'yes',
          evidenceId: recorded.evidence.evidenceId,
        }),
      ),
    );
    assert.equal(await harness.prisma.outreachEvidence.count({ where: { companyId: COMPANY_A } }), 1);

    const purged = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.purgeExpired({ companyId: COMPANY_A, now: '2026-06-01T00:00:00.000Z' }),
    );
    assert.equal(purged, 1);
    assert.equal(await harness.prisma.outreachEvidence.count({ where: { companyId: COMPANY_A } }), 0);

    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.publications.findForRun(COMPANY_A, seeded.run.runId),
    );
    assert.ok(stored !== null);
    assert.equal(stored.answer, 'yes', 'the attributed answer survives the evidence purge');
    assert.equal(stored.attribution?.displayName, 'Alpha Community Hall');
    assert.equal(stored.publishedAt, ANSWERED_AT, 'the source time is kept');
    assert.equal(stored.evidenceId, undefined, 'only the reference to the purged row goes');
  } finally {
    await harness.close();
  }
});

/**
 * The cancellation path names every live status it may find. The store decides from the row
 * it reads, so a running or waiting run is cancelled instead of throwing on the statuses it
 * did not hold, while a decided run is never moved again.
 */
test('a run in review may be cancelled or resumed, and a decided run stays decided', async () => {
  const CANCELLED_AT = '2026-04-02T01:20:00.000Z';
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const transition = (
      runId: string,
      expectedStatus: readonly CoordinationRunStatus[],
      expectedRevision: number,
      status: CoordinationRunStatus,
    ) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.coordination.runs.transition({
          companyId: COMPANY_A,
          runId,
          expectedStatus,
          expectedRevision,
          status,
          updatedAt: CANCELLED_AT,
        }),
      );

    const cancelled = await transition(
      seeded.run.runId,
      ['running', 'waiting', 'needs_review'],
      1,
      'cancelled',
    );
    assert.equal(cancelled.kind, 'updated');
    if (cancelled.kind !== 'updated') return;
    assert.equal(cancelled.run.status, 'cancelled');
    assert.equal(cancelled.run.revision, 2, 'the accepted transition bumps the revision');

    const repeated = await transition(
      seeded.run.runId,
      ['running', 'waiting', 'needs_review'],
      2,
      'cancelled',
    );
    assert.equal(repeated.kind, 'stale', 'a repeated cancel reports the state it found');
    if (repeated.kind === 'stale') assert.equal(repeated.run?.status, 'cancelled');

    const moved = await transition(seeded.run.runId, ['running'], 1, 'running');
    assert.equal(moved.kind, 'stale', 'a revision that moved is stale, not forced');

    // Review is resumable once nothing may still be in flight.
    const reviewed = await addRun(harness, { caseId: seeded.caseId, status: 'needs_review' });
    const resumed = await transition(reviewed.run.runId, ['needs_review'], 1, 'running');
    assert.equal(resumed.kind, 'updated');

    // A resume over a send that may already have left is refused; a cancel still stops it.
    const inReview = await addRun(harness, { caseId: seeded.caseId, status: 'needs_review' });
    const grant = await grantConsent(harness, seeded);
    const intent = buildDelivery({
      run: inReview.run,
      caseId: seeded.caseId,
      taskId: inReview.tasks[0]!.taskId,
      grantId: grant.consent.grantId,
      proposalId: grant.proposalId,
      consentDigest: grant.consentDigest,
    });
    await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));
    const raced = await transition(inReview.run.runId, ['needs_review'], 1, 'running');
    assert.equal(raced.kind, 'stale', 'an unreconciled send blocks a resume');
    const stopped = await transition(inReview.run.runId, ['needs_review'], 1, 'cancelled');
    assert.equal(stopped.kind, 'updated');

    // A published result is the customer's answer: review is not re-opened over it.
    const published = await addRun(harness, { caseId: seeded.caseId, status: 'needs_review' });
    const publication = buildPublication({
      run: published.run,
      caseId: seeded.caseId,
      outcome: 'needs_review',
      reason: 'the reply needs a person',
    });
    await harness.prisma.outreachPublication.create({ data: publicationRow(publication) });
    await harness.prisma.coordinationRun.update({
      where: { runId: published.run.runId },
      data: { publicationId: publication.publicationId },
    });
    assert.equal((await transition(published.run.runId, ['needs_review'], 1, 'cancelled')).kind, 'stale');
    assert.equal((await transition(published.run.runId, ['needs_review'], 1, 'running')).kind, 'stale');

    // answered, inconclusive and cancelled runs remain final.
    const answered = await addRun(harness, { caseId: seeded.caseId, status: 'answered' });
    await assert.rejects(
      () => transition(answered.run.runId, ['answered'], 1, 'cancelled'),
      (error: unknown) => errorCode(error) === 'contract_violation',
    );
  } finally {
    await harness.close();
  }
});
