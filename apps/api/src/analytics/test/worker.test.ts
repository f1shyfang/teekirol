import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bookingChangeAppliedSchema,
  bookingOperationRecordSchema,
  type BookingFixtureSnapshot,
} from '@teekirol/integrations';
import {
  analyticsLifecycleEventSchema,
  parametersDigest,
  type AnalyticsComponent,
  type AnalyticsLifecycleEvent,
} from '@teekirol/shared-types';

import {
  CASE,
  COMPANY,
  CONFIRMATION,
  DIGEST,
  DISPATCH_AUTHORIZATION,
  MESSAGE,
  OPERATION,
  OWNER,
  PROPOSAL,
  REVIEWER,
  agreement,
  basis,
  hold,
  rubric,
  taxonomy,
} from '../domain/test/support.js';
import { createAnalyticsWorker, type AnalyticsFixtureLedger } from '../worker.js';
import type {
  AnalyticsWorkerRuntime,
  AnalyticsWorkerStore,
  WorkerAssessmentPublication,
  WorkerClaim,
  WorkerDecisionPublication,
  WorkerPatternEvidence,
  WorkerHold,
  WorkerOperation,
  WorkerSnapshot,
  WorkerTopicPublication,
  WorkerTurn,
} from '../worker-port.js';

/**
 * The worker's transaction lifecycle, proved against a scripted store.
 *
 * These tests do not touch PostgreSQL and do not score anything themselves: the store is a
 * recorder and the domain reducers are the real ones. Each test changes one fact in a
 * verified baseline, so a passing test cannot pass because of another check.
 */

const OTHER_CASE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const INBOUND = '11111111-2222-4333-8444-555555555555';
const REPLY = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const BOOKING = '12121212-3434-4565-8787-909090909090';
const SERVICE = '23232323-4545-4676-8989-010101010101';
const RESOLUTION_EVENT = 'abababab-abab-4bab-8bab-abababababab';
/** The policy decision the dispatch authorization names: its own row, its own id. */
const POLICY_DECISION = '43434343-4444-4555-8666-777777777777';
const REOPEN_EVENT = 'acacacac-acac-4cac-8cac-acacacacacac';
const OPERATION_KEY = 'booking.change-1';
const REFERENCE = 'BK-1001';
const APPLIED_AT = '2026-01-12T08:59:00.000Z';
const RESOLVED_AT = '2026-01-12T09:00:00.000Z';
const ISSUED_AT = '2026-01-12T09:00:05.000Z';
const BEFORE_DEADLINE = '2026-01-15T08:59:00.000Z';
const AFTER_DEADLINE = '2026-01-15T09:00:00.000Z';
const LATER = '2026-01-16T09:00:00.000Z';
/** The trusted instant the fixture verification's success became effective. */
const VERIFIED_SINCE = '2026-01-12T08:58:30.000Z';
const TO_SLOT = { date: '2026-01-20', startTime: '10:00' } as const;
const FROM_SLOT = { date: '2026-01-13', startTime: '09:00' } as const;
const FEE_MINOR = 1500;
const CURRENCY = 'AUD';

const CLAIM: WorkerClaim = {
  companyId: COMPANY,
  workItemId: '31313131-4141-4515-1616-171717171717',
  subjectId: '32323232-4242-4626-2727-282828282828',
  subject: { kind: 'case', companyId: COMPANY, caseId: CASE },
  component: 'qa',
  generation: 4,
  deletionEpoch: 2,
  attemptCount: 1,
  maxAttempts: 5,
  leaseToken: '41414141-4242-4343-4444-454545454545',
  leaseExpiresAt: '2026-01-12T09:01:00.000Z',
  claimedAt: '2026-01-12T09:00:00.000Z',
};

/** The verified emitted reply: what the producer had observed when it answered. */
function outboundTurn(overrides: Partial<WorkerTurn> = {}): WorkerTurn {
  return {
    messageId: REPLY,
    direction: 'outbound',
    channel: 'web_chat',
    contentKind: 'readback',
    createdAt: ISSUED_AT,
    sequence: 1,
    resolutionClaimKind: 'action_confirmed',
    resolutionClaim: { kind: 'action_confirmed', operationId: OPERATION, externalReference: REFERENCE },
    text: 'The booking is moved to 20 January at 10:00. We will email the confirmation today.',
    contentComplete: true,
    provenance: null,
    replyBasis: basis({ replyMessageId: REPLY }),
    ...overrides,
  };
}

function inboundTurn(overrides: Partial<WorkerTurn> = {}): WorkerTurn {
  return {
    messageId: INBOUND,
    direction: 'inbound',
    channel: 'web_chat',
    contentKind: 'text',
    createdAt: '2026-01-12T08:58:00.000Z',
    sequence: 0,
    resolutionClaimKind: null,
    resolutionClaim: null,
    text: 'How much to move my booking to Thursday?',
    contentComplete: true,
    provenance: null,
    replyBasis: null,
    ...overrides,
  };
}

function snapshot(overrides: Partial<WorkerSnapshot> = {}): WorkerSnapshot {
  const base: WorkerSnapshot = {
    subjectId: CLAIM.subjectId,
    subject: CLAIM.subject,
    caseId: CASE,
    messageId: null,
    channel: 'web_chat',
    firstSeenAt: '2026-01-12T08:00:00.000Z',
    generation: 4,
    deletionEpoch: 2,
    retired: false,
    caseCreatedAt: '2026-01-12T08:00:00.000Z',
    asOf: '2026-01-12T09:05:00.000Z',
    case: {
      caseId: CASE,
      status: 'resolved',
      workflow: 'update_booking',
      primaryChannel: 'web_chat',
      ownerKind: 'automation',
      ownerId: null,
      automationPaused: false,
      verificationStatus: 'succeeded',
      verificationExpiresAt: LATER,
      handoffOwnsCase: false,
      createdAt: '2026-01-12T08:00:00.000Z',
      updatedAt: LATER,
    },
    turns: [inboundTurn(), outboundTurn()],
    operations: [operation()],
    handoffs: [],
    openHolds: [],
    holds: [],
    lifecycle: [lifecycleEvent()],
    provenanceTurns: 2,
    entitlement: null,
    policyDecisions: [
      {
        decisionId: POLICY_DECISION,
        policyId: 'booking-changes',
        policyVersion: '1.0.0',
        outcome: 'allow',
        approvalRequired: false,
      },
    ],
    approvals: [],
    merchantOutstanding: 0,
    merchantBlocker: null,
    incomplete: [],
    definitions: {
      rubrics: [rubric()],
      taxonomies: [taxonomy()],
      agreements: [agreement()],
    },
    retention: {
      companyId: COMPANY,
      sourceDays: 30,
      derivedDays: 30,
      auditDays: 365,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  };
  return { ...base, ...overrides };
}

function operation(overrides: Partial<WorkerOperation> = {}): WorkerOperation {
  return {
    operationId: OPERATION,
    operationKey: OPERATION_KEY,
    parametersDigest: DIGEST,
    action: 'booking.update',
    proposalId: PROPOSAL,
    workflow: 'update_booking',
    requestedAt: '2026-01-12T08:58:30.000Z',
    updatedAt: RESOLVED_AT,
    lastReconciledAt: null,
    status: 'confirmed',
    statusDetail: 'dispatched',
    externalReference: REFERENCE,
    requiresReconciliation: false,
    proposalParameters: { toSlot: { ...TO_SLOT }, feeMinor: FEE_MINOR, currency: CURRENCY, bookingId: BOOKING },
    confirmation: {
      confirmationId: CONFIRMATION,
      confirmedByActorId: OWNER,
      confirmedByKind: 'customer',
      parametersDigest: DIGEST,
      confirmedAt: '2026-01-12T08:58:40.000Z',
    },
    attempts: [
      {
        attemptNumber: 1,
        startedAt: '2026-01-12T08:58:45.000Z',
        finishedAt: RESOLVED_AT,
        outcome: 'succeeded',
      },
    ],
    dispatchAuthorization: {
      companyId: COMPANY,
      authorizationId: DISPATCH_AUTHORIZATION,
      caseId: CASE,
      operationId: OPERATION,
      operationKey: OPERATION_KEY,
      proposalId: PROPOSAL,
      workflow: 'update_booking',
      action: 'booking.update',
      resource: { type: 'booking', id: BOOKING },
      permittedActions: ['booking.update'],
      actor: { actorId: OWNER, subjectActorId: OWNER, kind: 'customer' },
      confirmation: {
        confirmationId: CONFIRMATION,
        confirmedByActorId: OWNER,
        parametersDigest: DIGEST,
        confirmedAt: '2026-01-12T08:58:40.000Z',
        digest: parametersDigest({ confirmationId: CONFIRMATION }),
      },
      verification: {
        confirmation: {
          verificationId: REVIEWER,
          revision: DIGEST,
          status: 'succeeded',
          validFrom: VERIFIED_SINCE,
          expiresAt: LATER,
          authorized: true,
        },
        dispatch: {
          verificationId: REVIEWER,
          revision: DIGEST,
          status: 'succeeded',
          validFrom: VERIFIED_SINCE,
          expiresAt: LATER,
          authorized: true,
        },
      },
      policy: { decisionId: POLICY_DECISION, policyId: 'booking-changes', policyVersion: '1.0.0' },
      claimToken: '51515151-5252-5353-5454-555555555555',
      dispatchAt: '2026-01-12T08:58:45.000Z',
      recordedAt: '2026-01-12T08:58:45.000Z',
    },
    ...overrides,
  };
}

/**
 * One captured lifecycle fact, encoded the way the store writes it.
 *
 * The resolved event carries the operation pointer the reader matches on: its own case, the
 * exact operation id, the parameters digest as both version and digest, and the structured
 * key, reference and action of the trusted operation. Nothing here is derived from the
 * expected decision: it restates the case's resolved status and the effect it resolved on.
 */
function lifecycleEvent(overrides: Partial<AnalyticsLifecycleEvent> = {}): AnalyticsLifecycleEvent {
  return analyticsLifecycleEventSchema.parse({
    companyId: COMPANY,
    eventId: RESOLUTION_EVENT,
    kind: 'case_resolved',
    subject: { kind: 'case', companyId: COMPANY, caseId: CASE },
    authority: 'automation',
    reasonCode: 'verified_booking_change',
    evidence: [
      {
        source: 'operation',
        sourceId: OPERATION,
        sourceVersion: DIGEST,
        digest: DIGEST,
        caseId: CASE,
        structured: { operationKey: OPERATION_KEY, reference: REFERENCE, action: 'booking.update' },
      },
    ],
    effectiveAt: RESOLVED_AT,
    recordedAt: RESOLVED_AT,
    sourceGeneration: 4,
    ...overrides,
  });
}

/* ------------------------------- the fixture ledger ------------------------------- */

/** The proof reader parses the snapshot itself, so the fixture only has to be shaped like it. */
function ledgerOf(snapshot: unknown): AnalyticsFixtureLedger {
  return { load: () => snapshot as BookingFixtureSnapshot };
}

/** The simulator's own two records of one applied change, plus the booking it left behind. */
function verifiedLedger() {
  const record = bookingOperationRecordSchema.parse({
    companyId: COMPANY,
    operationKey: OPERATION_KEY,
    status: 'confirmed',
    bookingId: BOOKING,
    parametersDigest: DIGEST,
    externalReference: REFERENCE,
    fee: { amountMinor: FEE_MINOR, currency: CURRENCY },
    appliedAt: APPLIED_AT,
  });
  const applied = bookingChangeAppliedSchema.parse({
    bookingId: BOOKING,
    serviceId: SERVICE,
    fromSlot: { ...FROM_SLOT },
    toSlot: { ...TO_SLOT },
    fee: { amountMinor: FEE_MINOR, currency: CURRENCY },
    bookingRevision: 2,
    appliedAt: APPLIED_AT,
    operationKey: OPERATION_KEY,
    externalReference: REFERENCE,
  });
  return {
    version: 1 as const,
    operations: [{ record, applied }],
    bookings: [
      {
        companyId: COMPANY,
        bookingId: BOOKING,
        serviceId: SERVICE,
        slot: { ...TO_SLOT },
        status: 'confirmed',
        revision: 2,
        charges: [
          {
            operationKey: OPERATION_KEY,
            amountMinor: FEE_MINOR,
            currency: CURRENCY,
            chargedAt: APPLIED_AT,
          },
        ],
      },
    ],
  };
}

/* ---------------------------------- the harness ---------------------------------- */

interface Harness {
  readonly runtime: AnalyticsWorkerRuntime;
  readonly store: AnalyticsWorkerStore;
  readonly calls: string[];
  readonly published: {
    assessment: WorkerAssessmentPublication[];
    topic: WorkerTopicPublication[];
    decision: WorkerDecisionPublication[];
    pattern: WorkerPatternEvidence[];
    settled: { outcome: string; reason: string }[];
    redriven: string[];
  };
  failPublish(error: unknown): void;
}

function harness(): Harness {
  const calls: string[] = [];
  const published: Harness['published'] = {
    assessment: [],
    topic: [],
    decision: [],
    pattern: [],
    settled: [],
    redriven: [],
  };
  let publishError: unknown = null;
  let claimComponent: AnalyticsComponent = 'qa';

  const store: AnalyticsWorkerStore = {
    async claim(input) {
      calls.push(`claim:${input.component}`);
      claimComponent = input.component;
      return { ...CLAIM, component: input.component };
    },
    async readSnapshot(input) {
      calls.push(`snapshot:${input.claim.generation}`);
      return snapshot({ subject: input.claim.subject });
    },
    async publishAssessment(input) {
      calls.push('publish:assessment');
      if (publishError !== null) throw publishError;
      published.assessment.push(input);
      return { assessmentId: '61616161-6262-6363-6464-656565656565', revision: 1 };
    },
    async publishTopicAssignment(input) {
      calls.push('publish:topic');
      if (publishError !== null) throw publishError;
      published.topic.push(input);
      return { assignmentId: '71717171-7272-7373-7474-757575757575', revision: 1 };
    },
    async publishShadowDecision(input) {
      calls.push('publish:decision');
      if (publishError !== null) throw publishError;
      published.decision.push(input);
      return { decisionId: '81818181-8282-8383-8484-858585858585', revision: 1, state: input.state };
    },
    async recordPatternEvidence(input) {
      calls.push('publish:pattern');
      published.pattern.push(input);
      return { proposalId: '91919191-9292-9393-9494-959595959595', revision: 1, created: true };
    },
    async settleFailure(input) {
      calls.push(`settle:${input.error.includes('retention') ? 'retrying' : 'retrying'}`);
      published.settled.push({ outcome: 'retrying', reason: input.error });
      return { state: 'retrying' };
    },
    async settleWithoutResult(input) {
      calls.push(`settle:${input.outcome}`);
      published.settled.push({ outcome: input.outcome, reason: input.reason });
    },
    async sweepExpiredLeases() {
      calls.push('sweep:leases');
      return { retrying: 1, exhausted: 0 };
    },
    async sweepDueDeadlines() {
      calls.push('sweep:deadlines');
      return { requeued: 2 };
    },
    async counts() {
      return { at: LATER, components: [] };
    },
    async redrive(input) {
      calls.push('redrive');
      published.redriven.push(input.workItemId);
    },
    async recordLifecycle(input) {
      calls.push('lifecycle');
      return { eventId: input.eventId, created: true };
    },
  };
  void claimComponent;

  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(store),
    snapshot: (work) => work(store),
  };
  return {
    runtime,
    store,
    calls,
    published,
    failPublish(error) {
      publishError = error;
    },
  };
}

/** One open hold, with the disposition column the store's reader adds. */
function held_(): WorkerHold {
  return { ...hold({ state: 'open', dispositionRevision: 0 }), dispositionKind: null };
}

function workerOf(input: {
  readonly harness: Harness;
  readonly ledger?: AnalyticsFixtureLedger | null;
  readonly now?: string;
  readonly language?: string;
}) {
  return createAnalyticsWorker({
    companyId: COMPANY,
    runtime: input.harness.runtime,
    ledger: input.ledger === undefined ? null : input.ledger,
    clock: { now: () => input.now ?? '2026-01-12T09:05:00.000Z' },
    workerId: 'worker-1',
    ...(input.language === undefined ? {} : { language: input.language }),
  });
}

/* ------------------------------------- tests ------------------------------------- */

test('a QA pass claims, reads once, evaluates outside the claim and publishes', async () => {
  const scenario = harness();
  const result = await workerOf({ harness: scenario }).runPass('qa');

  assert.equal(result.outcome, 'published');
  assert.deepEqual(scenario.calls, ['claim:qa', 'snapshot:4', 'publish:assessment']);
  const [publication] = scenario.published.assessment;
  assert.ok(publication !== undefined);
  // The generation the claim held travels into the publication, so the store can fence it.
  assert.equal(publication.claim.generation, 4);
  assert.equal(publication.claim.deletionEpoch, 2);
  assert.equal(publication.definitions.rubricId, 'booking_quality');
  assert.deepEqual(publication.weights, { outcome_accuracy: 2, next_step_clarity: 1 });
  // The reply is accurate and names both the actor and the timing: 2 and 2 out of 2 each.
  assert.equal(publication.total.kind, 'scored');
  assert.equal(publication.findings.length, 2);
  assert.ok(publication.citations.length > 0);
});

test('a lost lease is reported as lost and never retried', async () => {
  const scenario = harness();
  scenario.failPublish({ code: 'stale', message: 'the lease is stale' });
  const result = await workerOf({ harness: scenario }).runPass('qa');

  assert.equal(result.outcome, 'lost');
  assert.equal(scenario.published.settled.length, 0);
});

test('a failure with no lease loss takes the retry path', async () => {
  const scenario = harness();
  scenario.failPublish(new Error('the catalog is unavailable'));
  const result = await workerOf({ harness: scenario }).runPass('qa');

  assert.equal(result.outcome, 'retrying');
  assert.equal(scenario.published.settled.length, 1);
  assert.equal(scenario.published.settled[0]?.outcome, 'retrying');
});

test('a tenant with no retention schedule publishes nothing and retries', async () => {
  const scenario = harness();
  const worker = createAnalyticsWorker({
    companyId: COMPANY,
    runtime: {
      transaction: (work) => work(scenario.store),
      snapshot: async (work) => work({ ...scenario.store, readSnapshot: async () => snapshot({ retention: null }) }),
    },
    ledger: null,
    clock: { now: () => '2026-01-12T09:05:00.000Z' },
    workerId: 'worker-1',
  });
  const result = await worker.runPass('qa');

  assert.equal(result.outcome, 'retrying');
  assert.equal(scenario.published.assessment.length, 0);
  assert.equal(scenario.published.settled[0]?.reason, 'retention_unscheduled');
});

test('a provisional ticket is not graded but is still classified from its own message', async () => {
  const scenario = harness();
  const provisional = snapshot({
    subjectId: CLAIM.subjectId,
    subject: { kind: 'provisional', companyId: COMPANY, messageId: INBOUND },
    caseId: null,
    messageId: INBOUND,
    case: null,
    turns: [inboundTurn({ sequence: 0 })],
    operations: [],
  });
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work({ ...scenario.store, claim: async () => ({ ...CLAIM, subject: provisional.subject, component: 'topic' }) }),
    snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => provisional }),
  };
  const worker = createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: null,
    clock: { now: () => '2026-01-12T09:05:00.000Z' },
    workerId: 'worker-1',
  });

  const topicResult = await worker.runPass('topic');
  assert.equal(topicResult.outcome, 'published');
  const [assignment] = scenario.published.topic;
  assert.ok(assignment !== undefined);
  assert.equal(assignment.state, 'assigned');
  assert.equal(assignment.primaryTopicId, 'move_fee_question');
  // An unlinked ticket may cite only its own message: no case id, no case evidence.
  for (const citation of assignment.citations) {
    assert.equal(citation.caseId, undefined);
    assert.equal(citation.messageId, INBOUND);
  }

  const qaResult = await worker.runPass('qa');
  assert.equal(qaResult.outcome, 'unscored');
  assert.equal(scenario.published.assessment.length, 0);
});

test('a merchant send that may still reach the merchant on an old run blocks the unit', async () => {
  const scenario = harness();
  const blocked = snapshot({ merchantOutstanding: 1, merchantBlocker: 'Merchant send key-1 is unknown' });
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(scenario.store),
    snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => blocked }),
  };
  const worker = createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: ledgerOf(verifiedLedger()),
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  });

  await worker.runPass('eligibility');
  const [decision] = scenario.published.decision;
  assert.ok(decision !== undefined);
  assert.equal(decision.state, 'no_unit');
  assert.equal(decision.unitCount, 0);
  assert.ok(decision.reasons.includes('outstanding_merchant_send'));
});

test('an unreadable delivery history holds instead of releasing the unit', async () => {
  const scenario = harness();
  const unreadable = snapshot({
    merchantOutstanding: null,
    merchantBlocker: null,
    incomplete: ['merchant_history_unreadable'],
  });
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(scenario.store),
    snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => unreadable }),
  };
  const worker = createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: ledgerOf(verifiedLedger()),
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  });

  await worker.runPass('eligibility');
  const [decision] = scenario.published.decision;
  assert.ok(decision !== undefined);
  assert.equal(decision.state, 'hold');
  assert.equal(decision.unitCount, 0);
  assert.ok(decision.reasons.includes('unreadable_delivery_history'));
});

test('the observation period yields nothing before its deadline and one unit at it', async () => {
  const ledger = ledgerOf(verifiedLedger());

  const before = harness();
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime: before.runtime,
    ledger,
    clock: { now: () => BEFORE_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');
  const [pending] = before.published.decision;
  assert.ok(pending !== undefined);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.unitCount, 0);
  assert.equal(pending.observation?.startsAt, RESOLVED_AT);
  assert.equal(pending.observationHours, 72);
  assert.equal(pending.observation?.deadline, AFTER_DEADLINE);

  const after = harness();
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime: after.runtime,
    ledger,
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');
  const [eligible] = after.published.decision;
  assert.ok(eligible !== undefined);
  assert.equal(eligible.state, 'eligible');
  assert.equal(eligible.unitCount, 1);
  assert.ok(eligible.authority !== undefined);
  assert.equal(eligible.authority.operationKey, OPERATION_KEY);
  assert.equal(eligible.authority.reference, REFERENCE);
});

test('a fresh post-resolution turn holds the unit, and an absent ledger never proves one', async () => {
  const held = harness();
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(held.store),
    snapshot: (work) =>
      work({
        ...held.store,
        readSnapshot: async () =>
          snapshot({
            holds: [held_()],
            openHolds: [held_()],
          }),
      }),
  };
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: ledgerOf(verifiedLedger()),
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');
  const [decision] = held.published.decision;
  assert.ok(decision !== undefined);
  assert.equal(decision.unitCount, 0);
  assert.ok(decision.reasons.includes('undisposed_customer_contact'));

  const noLedger = harness();
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime: noLedger.runtime,
    ledger: null,
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');
  const [unproven] = noLedger.published.decision;
  assert.ok(unproven !== undefined);
  assert.equal(unproven.state, 'hold');
  assert.ok(unproven.reasons.includes('missing_historical_binding'));
});

test('an operation with no captured resolution fact yields no unit', async () => {
  const scenario = harness();
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(scenario.store),
    snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => snapshot({ lifecycle: [] }) }),
  };
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: ledgerOf(verifiedLedger()),
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');

  const [decision] = scenario.published.decision;
  assert.ok(decision !== undefined);
  // The operation row still says confirmed with a reference and a finished attempt, but the
  // mutable row is not a resolution record and the verifier cannot borrow its clock.
  assert.equal(decision.state, 'no_unit');
  assert.equal(decision.unitCount, 0);
  assert.ok(decision.reasons.includes('unresolved_operation'));
});


test('a policy decision that names another revision of the policy cannot approve the unit', async () => {
  const scenario = harness();
  // The row the authorization points at exists and allows, but it is a revision of the policy
  // the dispatch never ran under, so it proves nothing about this effect.
  const named = snapshot({
    policyDecisions: [
      {
        decisionId: POLICY_DECISION,
        policyId: 'booking-changes',
        policyVersion: '2.0.0',
        outcome: 'allow',
        approvalRequired: false,
      },
    ],
  });
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(scenario.store),
    snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => named }),
  };
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: ledgerOf(verifiedLedger()),
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');

  const [decision] = scenario.published.decision;
  assert.ok(decision !== undefined);
  assert.equal(decision.state, 'hold');
  assert.equal(decision.unitCount, 0);
  assert.ok(decision.reasons.includes('missing_historical_binding'));
});

test('a policy that requires approval releases the unit only for the approval it names', async () => {
  const approval = '62626262-7373-4444-8555-565656565656';
  const other = '72727272-8383-4444-8555-565656565656';

  const runFor = async (approvalId: string): Promise<WorkerDecisionPublication> => {
    const scenario = harness();
    const base = operation();
    const authorization = base.dispatchAuthorization;
    assert.ok(authorization !== null);
    const named = snapshot({
      operations: [
        {
          ...base,
          dispatchAuthorization: { ...authorization, policy: { ...authorization.policy, approvalId } },
        },
      ],
      policyDecisions: [
        {
          decisionId: POLICY_DECISION,
          policyId: 'booking-changes',
          policyVersion: '1.0.0',
          outcome: 'require_approval',
          approvalRequired: true,
        },
      ],
      approvals: [{ approvalId: approval, decisionId: POLICY_DECISION, status: 'approved' }],
    });
    const runtime: AnalyticsWorkerRuntime = {
      transaction: (work) => work(scenario.store),
      snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => named }),
    };
    await createAnalyticsWorker({
      companyId: COMPANY,
      runtime,
      ledger: ledgerOf(verifiedLedger()),
      clock: { now: () => AFTER_DEADLINE },
      workerId: 'worker-1',
    }).runPass('eligibility');
    const [decision] = scenario.published.decision;
    assert.ok(decision !== undefined);
    return decision;
  };

  const bound = await runFor(approval);
  assert.equal(bound.state, 'eligible');
  assert.equal(bound.unitCount, 1);

  // An approval exists and was granted, but the policy named another one: it cannot carry the unit.
  const unbound = await runFor(other);
  assert.equal(unbound.state, 'hold');
  assert.equal(unbound.unitCount, 0);
  assert.ok(unbound.reasons.includes('missing_historical_binding'));
});

test('a captured reopen without a later re-resolution keeps the positive cleared', async () => {
  const scenario = harness();
  const reopenedAt = '2026-01-12T10:00:00.000Z';
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(scenario.store),
    snapshot: (work) =>
      work({
        ...scenario.store,
        readSnapshot: async () =>
          snapshot({
            asOf: '2026-01-12T11:00:00.000Z',
            lifecycle: [
              lifecycleEvent(),
              lifecycleEvent({
                eventId: REOPEN_EVENT,
                kind: 'case_reopened',
                reasonCode: 'case_reopened',
                evidence: [],
                effectiveAt: reopenedAt,
                recordedAt: reopenedAt,
              }),
            ],
          }),
      }),
  };
  await createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: ledgerOf(verifiedLedger()),
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  }).runPass('eligibility');

  const [decision] = scenario.published.decision;
  assert.ok(decision !== undefined);
  // The earlier resolution predates the reopen and no re-resolution follows it, so the old
  // effect cannot be resurrected as a fresh unit.
  assert.equal(decision.state, 'no_unit');
  assert.equal(decision.unitCount, 0);
  assert.ok(decision.reasons.includes('reopened_pending_re_resolution'));
});

test('a tick restarts dead leases and due deadlines before it claims any work', async () => {
  const scenario = harness();
  const tick = await workerOf({ harness: scenario, ledger: null }).runTick();

  assert.deepEqual(scenario.calls.slice(0, 2), ['sweep:leases', 'sweep:deadlines']);
  assert.equal(tick.leases.retrying, 1);
  assert.equal(tick.deadlines.requeued, 2);
  assert.deepEqual(
    tick.passes.map((pass) => pass.component),
    ['qa', 'topic', 'eligibility'],
  );
});

test('a redrive names the actor and the reason, and never decides a result itself', async () => {
  const scenario = harness();
  await workerOf({ harness: scenario }).redrive({
    workItemId: CLAIM.workItemId,
    actorId: REVIEWER,
    reason: 'the rubric was republished, so the earlier failure was ours',
  });
  assert.deepEqual(scenario.published.redriven, [CLAIM.workItemId]);
  assert.equal(scenario.published.assessment.length, 0);
});

test('the worker refuses a snapshot that belongs to another tenant', async () => {
  const scenario = harness();
  const foreign = snapshot({
    subject: { kind: 'case', companyId: '99999999-8888-4777-8666-555555555555', caseId: OTHER_CASE },
  });
  const runtime: AnalyticsWorkerRuntime = {
    transaction: (work) => work(scenario.store),
    snapshot: (work) => work({ ...scenario.store, readSnapshot: async () => foreign }),
  };
  const worker = createAnalyticsWorker({
    companyId: COMPANY,
    runtime,
    ledger: null,
    clock: { now: () => AFTER_DEADLINE },
    workerId: 'worker-1',
  });
  const result = await worker.runPass('qa');

  assert.equal(result.outcome, 'retrying');
  assert.equal(scenario.published.assessment.length, 0);
});

test('the fee-pattern evidence is published as a draft the store owns the identity of', async () => {
  const scenario = harness();
  await workerOf({ harness: scenario }).recordPatternEvidence({
    draft: {
      dedupeKey: 'fee_disclosure:1.0.0:support_topics:1.0.0',
      patternId: 'fee_disclosure',
      patternVersion: '1.0.0',
      reasonCode: 'quoted_fee_omitted_before_question',
      driverTopicId: 'move_fee_question',
      window: { from: '2026-01-05T00:00:00.000Z', to: '2026-01-12T00:00:00.000Z' },
      taxonomyId: 'support_topics',
      taxonomyVersion: '1.0.0',
      observedPattern: 'four of six comparable offers were followed by a fee question',
      baseline: 'one of ten tickets previously',
      recommendation: 'quote the change fee before asking the customer to confirm',
      trialMetric: 'offers followed by a fee question / comparable offers',
      limitations: 'association only; no employee conclusion',
      supportingCases: [CASE],
      evidence: [
        {
          source: 'case_message',
          sourceId: REPLY,
          sourceVersion: ISSUED_AT,
          caseId: CASE,
          structured: { direction: 'outbound' },
        },
      ],
      channelMix: { web_chat: 4 },
      workflowMix: { update_booking: 4 },
      uncertainty: [],
      controls: [],
    },
    agreement: agreement(),
    taxonomy: taxonomy(),
    submitterActorId: REVIEWER,
  });

  const [publication] = scenario.published.pattern;
  assert.ok(publication !== undefined);
  assert.equal(publication.patternId, 'fee_disclosure');
  assert.equal(publication.reasonCode, 'quoted_fee_omitted_before_question');
  assert.equal(publication.revision.authorActorId, REVIEWER);
  assert.deepEqual(publication.revision.supportingCases, [CASE]);
});
