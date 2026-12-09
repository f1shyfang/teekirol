/**
 * Recovery suites for the three gaps an independent review found in the coordination slice.
 *
 * 1. A merchant refusal the provider wrote down is an effect-free fact with an identity. It
 *    settles the case's send in both reconciliation paths — the bounded sweep and the scoped
 *    operator action — under the same case/key/generation fence as an accepted receipt, and the
 *    refused key is never presented to the transport again.
 * 2. An explicit operator resume is a gated decision, not a status write: the durable record of
 *    why the review was opened decides whether a settled send may release it.
 * 3. The bounded receipt sweep rotates fairly: the least recently reconciled keys first, with
 *    the sweep's own cursor and never the send's attempt time, so older persistent unknowns
 *    cannot starve a newer send that does have an authoritative answer.
 *
 * The store is in memory (see `support.ts`); it reproduces the repository's conditional writes,
 * including the fairness ordering and the claim's refusal of a spent key. The PostgreSQL suites
 * prove the statements those semantics are written in.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  coordinationReviewCauses,
  outreachConsentDigest,
  type CoordinationAuditEvent,
  type CoordinationCaseGateState,
  type CoordinationRun,
  type CoordinationScope,
  type CoordinationStore,
  type OutreachConsent,
  type OutreachDelivery,
  type OutreachDeliveryRepository,
  type OutreachEvidence,
  type OutreachPublication,
} from '@teekirol/shared-types';

import {
  dispatchOutreachStep,
  reconcileCaseEffects,
  releaseByOperator,
  runMaintenance,
} from '../dispatch.js';
import type { CoordinationDeps } from '../deps.js';
import type { OutreachTransportPort } from '../ports.js';
import { TEST_DIRECTORY } from './support.js';
import {
  ACTOR_ID,
  CASE_ID,
  COMPANY,
  CONSENT_EXPIRES,
  FixedClock,
  NOW,
  PROPOSED_AT,
  SESSION_BINDING,
  SequentialIds,
  VERIFICATION_ID,
  FakeCoordinationStore,
  depsFor,
  deliveryDocument,
  emptyWorld,
  openCase,
  outreachTerms,
  reviewOpenedAudit,
  refusingTransport,
  runDocument,
  taskDocuments,
  testTransport,
  type World,
} from './support.js';

/** A live grant with the identity a resume re-checks: customer, session and verification. */
function liveConsent(input: {
  readonly proposalId: string;
  readonly requestId: string;
  readonly grantId?: string;
  readonly expiresAt?: string;
}): OutreachConsent {
  const terms = outreachTerms(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt });
  return {
    contractVersion: '1.0',
    grantId: input.grantId ?? 'cccccccc-0000-4000-8000-0000000000aa',
    proposalId: input.proposalId,
    companyId: COMPANY,
    caseId: CASE_ID,
    requestId: input.requestId,
    terms,
    consentDigest: outreachConsentDigest(terms),
    proposedAt: PROPOSED_AT,
    status: 'active',
    grantedBy: { kind: 'customer', actorId: ACTOR_ID },
    sessionBinding: SESSION_BINDING,
    verificationId: VERIFICATION_ID,
    consentedAt: PROPOSED_AT,
  };
}

interface CaseSetup {
  readonly world: World;
  readonly ids: SequentialIds;
  readonly clock: FixedClock;
  readonly run: CoordinationRun;
  readonly consent: OutreachConsent;
}

function depsOver(
  setup: CaseSetup,
  transport: OutreachTransportPort,
  overrides: Partial<CoordinationDeps> = {},
): CoordinationDeps {
  const store = new FakeCoordinationStore(setup.world, setup.ids);
  return { ...depsFor({ store, clock: setup.clock, ids: setup.ids, transport }), ...overrides };
}

/** One case with one live inquiry whose send is unaccounted for. */
function unknownSend(input: { readonly runStatus?: CoordinationRun['status'] } = {}): CaseSetup {
  const world = emptyWorld(openCase());
  const ids = new SequentialIds();
  const clock = new FixedClock();
  const consent = liveConsent({ proposalId: ids.uuid(), requestId: 'chat.request.refusal' });
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: input.runStatus ?? 'running',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  (world.deliveries as OutreachDelivery[]).push({
    ...deliveryDocument({
      run,
      intentId: ids.uuid(),
      taskId: tasks[0]!.taskId,
      grantId: consent.grantId,
      proposalId: consent.proposalId,
    }),
    state: 'unknown',
    requiresReconciliation: true,
    lastAttemptAt: PROPOSED_AT,
  });
  return { world, ids, clock, run, consent };
}

// ------------------------------------------------------- finding 1: a recorded refusal settles

test('a recorded refusal settles the sweep\'s send under its fence and is never retried', async () => {
  const setup = unknownSend();
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const refusal = 'receipt.fixture.refused';
  const sends: string[] = [];
  const transport: OutreachTransportPort = {
    ...refusingTransport(setup.world, { [delivery.sendKey]: refusal }),
    send: async (request) => {
      sends.push(request.sendKey);
      return { kind: 'rejected', reason: 'the provider refused the message' };
    },
  };
  const deps = depsOver(setup, transport);

  const first = await runMaintenance(deps, COMPANY);
  assert.equal(first.reconciled, 1, 'the refusal is settled as one new fact');

  const settled = setup.world.deliveries.find((row) => row.intentId === delivery.intentId);
  assert.equal(settled?.state, 'failed', 'nothing left, so the send is a settled failure');
  assert.equal(settled?.providerReceiptRef, refusal, 'the refusal keeps the identity it was written with');
  assert.equal(settled?.requiresReconciliation, false, 'nothing is left to reconcile');
  assert.equal(settled?.acknowledgedAt, undefined, 'nothing claims that a message left');
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_failed').length, 1, 'the failure is audited once');
  assert.equal(
    setup.world.audits.filter((row) => row.kind === 'send_acknowledged').length,
    0,
    'a refusal is never audited as an acknowledgement',
  );

  const contact = setup.world.tasks.find((row) => row.role === 'outreach');
  assert.equal(contact?.state, 'failed', 'the refused step is spent, not satisfied');
  assert.equal(
    setup.world.runs.find((row) => row.runId === setup.run.runId)?.status,
    'needs_review',
    'a person has to decide what the case does next',
  );
  const review = setup.world.audits.filter((row) => row.kind === 'operator_review_opened');
  assert.equal(review.length, 1);
  assert.equal(review[0]?.detail?.cause, coordinationReviewCauses.sendRefused, 'the review records why it opened');

  // The refusal is a durable fact: a second sweep settles nothing, audits nothing and does not
  // ask the provider again, because the row is no longer outstanding.
  const lookupsBefore = setup.world.lookups.length;
  const second = await runMaintenance(deps, COMPANY);
  assert.equal(second.reconciled, 0, 'a settled refusal is not settled twice');
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_failed').length, 1);
  assert.equal(setup.world.lookups.length, lookupsBefore, 'a settled refusal is no longer looked up');

  // No dispatch presents the refused key to the transport again, even with attempts left.
  const worked = await dispatchOutreachStep(deps, setup.run, contact!.stepKey, NOW);
  assert.equal(worked, false, 'nothing is sent for a spent key');
  assert.deepEqual(sends, [], 'the refused key is never presented again');
  assert.equal(
    setup.world.deliveries.find((row) => row.intentId === delivery.intentId)?.providerReceiptRef,
    refusal,
    'the refusal identity is not overwritten',
  );
});

test('a scoped reconcile settles a refusal once, and a different identity for the same send is fenced', async () => {
  const setup = unknownSend();
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const refusal = 'receipt.fixture.scoped-refusal';
  const deps = depsOver(setup, refusingTransport(setup.world, { [delivery.sendKey]: refusal }));

  const report = await reconcileCaseEffects(deps, COMPANY, CASE_ID);
  assert.equal(report.reconciled, 1, 'the operator check settles the refusal it can prove');

  const settled = setup.world.deliveries.find((row) => row.intentId === delivery.intentId);
  assert.equal(settled?.state, 'failed');
  assert.equal(settled?.providerReceiptRef, refusal);
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_failed').length, 1);

  // The same refusal, asked again, is the same fact: nothing is written and nothing is audited.
  const repeat = await reconcileCaseEffects(deps, COMPANY, CASE_ID);
  assert.equal(repeat.reconciled, 0, 'a repeat of the same refusal settles nothing new');
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_failed').length, 1);

  // A receipt that claims the message left is a different fact for a send already refused, and
  // it is fenced rather than allowed to overwrite what the provider wrote down.
  const divergent = await deps.store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.reconcile({
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: setup.run.runId,
      intentId: delivery.intentId,
      expectedLeaseGeneration: settled?.leaseGeneration ?? 0,
      state: 'accepted',
      recordedAt: '2026-04-02T05:00:00.000Z',
      providerReceiptRef: refusal,
    }),
  );
  assert.equal(divergent.kind, 'fenced', 'an acceptance cannot replace a refusal');
  assert.equal(divergent.intent?.state, 'failed');
  assert.equal(divergent.intent?.acknowledgedAt, undefined);
});

test('a refusal found after cancellation keeps the case cancelled and hands it back safely', async () => {
  const setup = unknownSend({ runStatus: 'cancelled' });
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const refusal = 'receipt.fixture.refusal-after-cancel';
  const deps = depsOver(setup, refusingTransport(setup.world, { [delivery.sendKey]: refusal }));

  await runMaintenance(deps, COMPANY);

  const settled = setup.world.deliveries.find((row) => row.intentId === delivery.intentId);
  assert.equal(settled?.state, 'failed', 'the fact is recorded');
  assert.equal(settled?.providerReceiptRef, refusal);
  assert.equal(
    setup.world.runs.find((row) => row.runId === setup.run.runId)?.status,
    'cancelled',
    'a cancelled inquiry is not reopened by a refusal',
  );
  assert.equal(
    setup.world.audits.filter((row) => row.kind === 'operator_review_opened').length,
    0,
    'a stopped run is not audited as opened for review',
  );

  // The case no longer holds an effect, so the case is not held open over a message that
  // provably did not leave: it can be handed back rather than blocked on review.
  const outstanding = await deps.store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.listOutstandingForCase(COMPANY, CASE_ID),
  );
  assert.deepEqual(outstanding, [], 'a refused send does not hold the case open');
});

// --------------------------------------------------- finding 2: the gated operator resume seam

interface ResumeSceneOptions {
  readonly caseState?: Partial<CoordinationCaseGateState>;
  readonly reviewCause?: string | null;
  /** A review record written before causes existed: only its sentence survives. */
  readonly legacyReason?: string;
  readonly evidenceState?: OutreachEvidence['state'];
  readonly recordEvidenceAudit?: 'evidence_conflicting' | 'evidence_unsupported';
  readonly expireConsent?: boolean;
  readonly ownRunStatus?: CoordinationRun['status'];
  readonly publication?: boolean;
  readonly policy?: CoordinationDeps['policy'];
  readonly directory?: CoordinationDeps['directory'];
  readonly authority?: CoordinationDeps['authority'];
  readonly extraOutstanding?: boolean;
  /** The run's own send: an acceptance by default, a refusal, an unresolved send or none. */
  readonly deliveryState?: OutreachDelivery['state'] | 'none';
}

/**
 * One case held in review with one settled send, arranged for one gate at a time.
 *
 * The send is accepted and acknowledged — a case a person is entitled to resume — so a refusal
 * a test sees comes from the gate under test and not from an unresolved effect.
 */
function resumeScene(options: ResumeSceneOptions = {}) {
  // The case a resume is decided on is one an operator holds: the review is theirs to release, and
  // the claim the console's snapshot saw is the claim the gate compares with under the lock. A
  // fixture that left the case unowned would model a release no operator may make.
  const world = emptyWorld({
    ...openCase(),
    ownerKind: 'operator',
    ownerId: ACTOR_ID,
    automationPaused: true,
    ...options.caseState,
  });
  const ids = new SequentialIds();
  const clock = new FixedClock();
  const consent = liveConsent({
    proposalId: ids.uuid(),
    requestId: 'chat.request.resume-gate',
    ...(options.expireConsent === true ? { expiresAt: '2026-04-01T00:00:00.000Z' } : {}),
  });
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: options.ownRunStatus ?? 'needs_review',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(
    { ...tasks[0]!, state: 'completed', attemptCount: 1 },
    tasks[1]!,
  );
  const delivery = deliveryDocument({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    state: 'accepted',
    acknowledgedAt: PROPOSED_AT,
    providerReceiptRef: 'receipt.fixture.accepted',
  });
  // The send the run made: an accepted, acknowledged delivery unless a test asks for the record
  // of a send that provably never left, an unresolved one, or no send at all.
  const deliveryState = options.deliveryState ?? 'accepted';
  if (deliveryState === 'accepted') {
    (world.deliveries as OutreachDelivery[]).push(delivery);
  } else if (deliveryState === 'failed') {
    // A refusal the provider wrote down: settled, and nothing left the building.
    (world.deliveries as OutreachDelivery[]).push({
      ...delivery,
      state: 'failed',
      requiresReconciliation: false,
      acknowledgedAt: undefined,
      providerReceiptRef: 'receipt.fixture.refused',
    });
  } else if (deliveryState !== 'none') {
    (world.deliveries as OutreachDelivery[]).push({
      ...delivery,
      state: deliveryState,
      requiresReconciliation: true,
      acknowledgedAt: undefined,
    });
  }

  const cause = options.reviewCause === undefined ? coordinationReviewCauses.sendUnsettled : options.reviewCause;
  if (cause !== null) (world.audits as CoordinationAuditEvent[]).push(reviewOpenedAudit({ run, cause }));
  if (options.legacyReason !== undefined) {
    // A review opened by the previous schema: the sentence, and no cause code.
    (world.audits as CoordinationAuditEvent[]).push({
      contractVersion: '1.0',
      eventId: ids.uuid(),
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      occurredAt: NOW,
      kind: 'operator_review_opened',
      actorKind: 'service',
      reason: options.legacyReason,
    });
  }
  if (options.recordEvidenceAudit !== undefined) {
    (world.audits as CoordinationAuditEvent[]).push({
      contractVersion: '1.0',
      eventId: ids.uuid(),
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      occurredAt: NOW,
      kind: options.recordEvidenceAudit,
      actorKind: 'service',
      reason: 'an authenticated reply was not an answer, or contradicted another',
    });
  }
  if (options.evidenceState !== undefined) {
    (world.evidence as OutreachEvidence[]).push({
      contractVersion: '1.0',
      evidenceId: ids.uuid(),
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      taskId: tasks[1]!.taskId,
      intentId: delivery.intentId,
      answer: 'yes',
      source: {
        kind: 'merchant_email',
        providerAccountRef: 'mailbox.fixture.team',
        providerEventId: 'event.fixture.resume',
        directoryId: 'fixture-directory',
        directoryVersion: '2026-04-01.1',
        merchantRef: 'merchant.step-free.alpha',
        merchantDisplayName: 'Alpha Community Hall',
        merchantPrincipalRef: 'principal.merchant.alpha',
        replyHandleDigest: delivery.replyHandleDigest,
        threadRef: 'thread.fixture.team.0001',
      },
      dedupeKey: 'ev.fixture.resume',
      receivedAt: '2026-04-02T01:00:00.000Z',
      recordedAt: '2026-04-02T01:00:00.000Z',
      expiresAt: CONSENT_EXPIRES,
      state: options.evidenceState,
    });
  }
  if (options.publication === true) {
    (world.publications as OutreachPublication[]).push({
      contractVersion: '1.0',
      publicationId: ids.uuid(),
      resultId: `outreach.result-${run.runId}`,
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      outcome: 'answered',
      answer: 'yes',
      reason: 'the merchant answered the approved question',
      publishedAt: NOW,
    });
  }
  if (options.extraOutstanding === true) {
    // An older inquiry of the same case whose message may still have landed.
    const earlier = runDocument({
      runId: ids.uuid(),
      caseId: CASE_ID,
      status: 'cancelled',
      grantId: consent.grantId,
      createdAt: '2026-04-02T00:10:00.000Z',
    });
    (world.runs as CoordinationRun[]).push(earlier);
    (world.deliveries as OutreachDelivery[]).push({
      ...deliveryDocument({
        run: earlier,
        intentId: ids.uuid(),
        taskId: tasks[0]!.taskId,
        grantId: consent.grantId,
        proposalId: consent.proposalId,
      }),
      state: 'unknown',
      requiresReconciliation: true,
    });
  }

  const deps: CoordinationDeps = {
    ...depsOver({ world, ids, clock, run, consent }, testTransport(world, {})),
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    ...(options.authority === undefined ? {} : { authority: options.authority }),
  };
  return { world, ids, clock, run, consent, deps };
}

async function releaseResume(options: ResumeSceneOptions): Promise<string> {
  const scene = resumeScene(options);
  const released = await releaseByOperator(scene.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  return released.kind === 'refused' ? released.reason : released.kind;
}

test('an operator resume is refused for every gate the send boundary also enforces', async () => {
  assert.match(await releaseResume({ publication: true }), /^already_published/);
  assert.match(await releaseResume({ ownRunStatus: 'cancelled' }), /^run_not_in_review/);
  assert.match(await releaseResume({ expireConsent: true }), /^consent_expired/);
  assert.match(await releaseResume({ caseState: { status: 'closed' } }), /^case_closed/);
  assert.match(
    await releaseResume({ caseState: { verificationStatus: 'expired' } }),
    /^authority_missing/,
    'a stale case verification stops a resume',
  );
  assert.match(
    await releaseResume({ authority: { current: async () => ({ kind: 'not_verified', reason: 'the session ended' }) } }),
    /^authority_missing/,
  );
  assert.match(
    await releaseResume({
      policy: { current: async () => ({ policyVersion: '3.0.0', outcome: 'deny', reason: 'withdrawn', enabled: true }) },
    }),
    /^policy_changed/,
  );
  assert.match(
    await releaseResume({
      directory: { ...TEST_DIRECTORY, current: async () => ({ directoryId: 'fixture-directory', version: '2026-05-01.1' }) },
    }),
    /^directory_changed/,
    'a newer directory release is not the one the customer approved',
  );
  assert.match(
    await releaseResume({
      directory: {
        ...TEST_DIRECTORY,
        resolve: async () => ({
          directoryId: 'fixture-directory',
          directoryVersion: '2026-04-01.1',
          merchantRef: 'merchant.step-free.alpha',
          displayName: 'Alpha Community Hall',
          channel: 'email' as const,
          destinationRef: 'dest.fixture.alpha.other',
          merchantPrincipalRef: 'principal.merchant.alpha',
          verification: 'sandbox_verified' as const,
        }),
      },
    }),
    /^directory_changed/,
    'another recipient in the approved release is not the approved one',
  );
  assert.match(await releaseResume({ extraOutstanding: true }), /^unresolved_effect/);
});

test('a resume cannot clear a review that a settled receipt does not answer', async () => {
  assert.match(await releaseResume({ reviewCause: null }), /^review_not_resumable/);
  assert.match(
    await releaseResume({ reviewCause: coordinationReviewCauses.replyQuarantined }),
    /^quarantine_unresolved/,
    'a quarantined reply is not a send outcome',
  );
  assert.match(await releaseResume({ reviewCause: coordinationReviewCauses.unsupportedReply }), /^review_not_resumable/);
  assert.match(
    await releaseResume({ evidenceState: 'conflicting' }),
    /^evidence_conflict/,
    'a stored conflict stays a person\'s decision',
  );
  assert.match(
    await releaseResume({ evidenceState: 'unsupported' }),
    /^unsupported_reply/,
    'an unread reply stays a person\'s decision',
  );
  // Retention can delete the evidence; the audit row that recorded it cannot be purged, so the
  // reason survives and the review stays held.
  assert.match(
    await releaseResume({ recordEvidenceAudit: 'evidence_conflicting' }),
    /^evidence_conflict/,
    'a conflict whose evidence was purged still holds the review',
  );
  assert.match(
    await releaseResume({ recordEvidenceAudit: 'evidence_unsupported' }),
    /^unsupported_reply/,
    'an unsupported reply whose evidence was purged still holds the review',
  );
});

test('a resume needs a delivery that happened, and only the owning operator may take it', async () => {
  // Nothing left the building, so a resumed inquiry would wait for a reply to a message that was
  // never sent. The case can be handed back; the send cannot be re-opened.
  assert.match(await releaseResume({ deliveryState: 'failed' }), /^send_not_delivered/);
  assert.match(await releaseResume({ deliveryState: 'none' }), /^send_not_delivered/);
  // An unresolved send is the question the review exists for, and it holds the case first.
  assert.match(await releaseResume({ deliveryState: 'unknown' }), /^unresolved_effect/);

  // The case's current owner decides. A case another operator holds is theirs to release, and the
  // comparison is made against the owner read under the lock, not against the caller's claim.
  const owner = resumeScene({
    caseState: { ownerKind: 'operator', ownerId: ACTOR_ID, claimVersion: 2, automationPaused: true },
  });
  const released = await releaseByOperator(owner.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(released.kind, 'released', 'the operator who owns the case releases it');

  const other = resumeScene({
    caseState: {
      ownerKind: 'operator',
      ownerId: 'aaaaaaaa-0000-4000-8000-0000000000ff',
      claimVersion: 2,
      automationPaused: true,
    },
  });
  const refused = await releaseByOperator(other.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(refused.kind, 'refused', "another operator's case is not released by this one");
  assert.match(refused.kind === 'refused' ? refused.reason : '', /^not_case_owner/);

  // Ownership that went back to automation while the console held its snapshot is not a handback
  // for the operator to grant: the gate reads the owner the locked case records, not the one the
  // caller's page was rendered from.
  const returned = resumeScene({
    caseState: { ownerKind: 'automation', ownerId: undefined, automationPaused: false },
  });
  const unowned = await releaseByOperator(returned.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(unowned.kind, 'refused', 'a case automation owns is not an operator release');
  assert.match(unowned.kind === 'refused' ? unowned.reason : '', /^not_case_owner/);
  assert.equal(
    returned.world.runs.find((row) => row.runId === returned.run.runId)?.status,
    'needs_review',
    'the held inquiry is left exactly as it was',
  );
});

test('a case that moves while the releases are resolved is refused, not released on stale facts', async () => {
  // The policy release is resolved between the two decisions, which is exactly the window a case
  // can change owners in: the decision must not be taken on the ownership it was started for.
  let scene: ReturnType<typeof resumeScene> | undefined;
  const racy: CoordinationDeps['policy'] = {
    current: async () => {
      const caseState = scene?.world.cases[0] as CoordinationCaseGateState | undefined;
      if (caseState !== undefined) {
        (caseState as { ownerId: string }).ownerId = 'aaaaaaaa-0000-4000-8000-0000000000ff';
        (caseState as { claimVersion: number }).claimVersion = 3;
      }
      return { policyVersion: '2.0.0', outcome: 'allow', reason: 'allowed', enabled: true };
    },
  };
  scene = resumeScene({
    caseState: { ownerKind: 'operator', ownerId: ACTOR_ID, claimVersion: 2, automationPaused: true },
    policy: racy,
  });
  const released = await releaseByOperator(scene.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(released.kind, 'refused', 'the case was not the one the decision was made for');
  assert.match(released.kind === 'refused' ? released.reason : '', /ownership changed/);
  assert.equal(
    scene.world.runs.find((row) => row.runId === scene!.run.runId)?.status,
    'needs_review',
    'nothing is moved on facts that no longer describe the case',
  );
});

test('a review opened before causes existed is read from the sentence it recorded', async () => {
  // The previous schema wrote the reason and no cause code. A send-only sentence still says a
  // settled receipt may release the review...
  assert.equal(
    await releaseResume({
      reviewCause: null,
      legacyReason: 'an unacknowledged send needs review',
    }),
    'released',
    'a legacy send-only review is resumable when its own record proves it',
  );
  assert.equal(
    await releaseResume({
      reviewCause: null,
      legacyReason: 'the send outcome could not be resolved',
    }),
    'released',
    'each send-only sentence the previous schema wrote is read as the cause it named',
  );
  // ...and a sentence that names anything else, or no record at all, keeps holding the case.
  assert.match(
    await releaseResume({
      reviewCause: null,
      legacyReason: 'a reply arrived on an unexpected conversation',
    }),
    /^review_not_resumable/,
    'a legacy sentence about anything but a send stays held',
  );
  assert.match(
    await releaseResume({ reviewCause: null }),
    /^review_not_resumable/,
    'a review nobody recorded is not resumable',
  );
});

test('an eligible resume re-opens the run, audits its basis and leaves ownership untouched', async () => {
  const scene = resumeScene({ caseState: { ownerKind: 'operator', automationPaused: true } });
  const released = await releaseByOperator(scene.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });

  assert.equal(released.kind, 'released', 'every gate holds, so the operator releases the inquiry');
  assert.equal(released.kind === 'released' ? released.state : '', 'running');
  assert.equal(scene.world.runs.find((row) => row.runId === scene.run.runId)?.status, 'running');
  const caseState = scene.world.cases[0] as CoordinationCaseGateState;
  assert.equal(caseState.ownerKind, 'operator', 'release never takes the case from its owner');
  assert.equal(caseState.automationPaused, true);

  const auditRows = scene.world.audits.filter((row) => row.kind === 'operator_review_released');
  assert.equal(auditRows.length, 1, 'the release is audited once');
  assert.equal(auditRows[0]?.actorKind, 'operator');
  assert.equal(auditRows[0]?.actorId, ACTOR_ID);
  assert.equal(auditRows[0]?.detail?.basis, coordinationReviewCauses.sendUnsettled, 'the basis is recorded');
});

test('a resumed run works nothing until the case is handed back from its owner', async () => {
  // A live inquiry an operator owns whose contact step is due: the send boundary refuses to work
  // it, and the handback is what lets the same step run.
  const world = emptyWorld({ ...openCase(), ownerKind: 'operator', automationPaused: true });
  const ids = new SequentialIds();
  const clock = new FixedClock();
  const consent = liveConsent({ proposalId: ids.uuid(), requestId: 'chat.request.handback' });
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: consent.grantId });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);

  const sends: string[] = [];
  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    send: async (request) => {
      sends.push(request.sendKey);
      return { kind: 'accepted', providerReceiptRef: 'receipt.fixture.handback', acceptedAt: NOW };
    },
  };
  const deps = depsOver({ world, ids, clock, run, consent }, transport);

  const held = await dispatchOutreachStep(deps, run, tasks[0]!.stepKey, NOW);
  assert.equal(held, false, 'the ownership gate holds the work');
  assert.deepEqual(sends, [], 'no message leaves while an operator owns the case');
  assert.equal(world.tasks.find((row) => row.taskId === tasks[0]!.taskId)?.state, 'ready', 'the claim is given back');

  // Handed back to automation, the same work is dispatchable again.
  const caseState = world.cases[0] as CoordinationCaseGateState;
  (caseState as { ownerKind: string }).ownerKind = 'automation';
  (caseState as { automationPaused: boolean }).automationPaused = false;
  const worked = await dispatchOutreachStep(deps, run, tasks[0]!.stepKey, NOW);
  assert.equal(worked, true, 'the handback lets the inquiry work again');
  assert.equal(sends.length, 1);
});

test('a refused send settles the case but cannot be resumed into waiting for a reply', async () => {
  const setup = unknownSend();
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const refusal = 'receipt.fixture.refused-then-resumed';
  const sends: string[] = [];
  const transport: OutreachTransportPort = {
    ...refusingTransport(setup.world, { [delivery.sendKey]: refusal }),
    send: async (request) => {
      sends.push(request.sendKey);
      return { kind: 'rejected', reason: 'the provider refused the message' };
    },
  };
  const deps = depsOver(setup, transport);

  await runMaintenance(deps, COMPANY);
  // Nothing left the building, so there is no reply for a resumed inquiry to wait for: the case
  // can be handed back by the operator's own case action, and the inquiry stays as it is. The
  // operator holds the case it asks about, so the refusal is about the send and not the ownership.
  const heldCase = setup.world.cases[0] as CoordinationCaseGateState;
  (heldCase as { ownerKind: string }).ownerKind = 'operator';
  (heldCase as { ownerId?: string }).ownerId = ACTOR_ID;
  (heldCase as { automationPaused: boolean }).automationPaused = true;
  const released = await releaseByOperator(deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(released.kind, 'refused', 'a spent key is not re-opened as a waiting inquiry');
  assert.match(
    released.kind === 'refused' ? released.reason : '',
    /^send_not_delivered/,
    'the refusal says why: nothing was delivered',
  );
  assert.equal(
    setup.world.runs.find((row) => row.runId === setup.run.runId)?.status,
    'needs_review',
    'the run keeps the status the decision held it in',
  );

  // No sweep presents the spent key again, and the refusal is never re-recorded as a success.
  await runMaintenance(deps, COMPANY);
  assert.deepEqual(sends, [], 'a permanently refused key is never retried');
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_failed').length, 1, 'the refusal is not re-recorded');
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_acknowledged').length, 0);
});

test('a cancel with nothing left to stop revokes nothing and audits nothing', async () => {
  // The inquiry already stopped. A cancellation that revoked the grant and wrote its own audit row
  // anyway would report that it stopped something it did not.
  const scene = resumeScene({ ownRunStatus: 'cancelled' });
  const decided = await releaseByOperator(scene.deps, {
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: false,
  });
  assert.equal(decided.kind, 'refused', 'there is no live inquiry to cancel');
  assert.equal(
    scene.world.audits.filter((row) => row.kind === 'operator_review_released').length,
    0,
    'nothing is audited as released',
  );
  assert.equal(scene.world.consents[0]?.status, 'active', 'the grant is left exactly as it was');
  assert.equal(scene.world.runs[0]?.status, 'cancelled', 'the run keeps its own status');
});

test('a delayed result never replaces a settled send, and never moves its attempt timeline', async () => {
  const setup = unknownSend();
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const kept = 'receipt.fixture.settled-first';
  // The send already left and was acknowledged at its own attempt time.
  (setup.world.deliveries as OutreachDelivery[])[0] = {
    ...delivery,
    state: 'accepted',
    acknowledgedAt: '2026-04-02T01:12:00.000Z',
    requiresReconciliation: false,
    providerReceiptRef: kept,
    lastAttemptAt: PROPOSED_AT,
  };
  const deps = depsOver(setup, testTransport(setup.world, {}));
  const reconcile = (input: Parameters<OutreachDeliveryRepository['reconcile']>[0]) =>
    deps.store.transaction(COMPANY, (scope) => scope.coordination.deliveries.reconcile(input));

  // A refusal that reuses the accepted receipt's own reference is still a different fact: the
  // provider's reference names a key, and what happened to it is part of the record.
  const refused = await reconcile({
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: setup.run.runId,
    intentId: delivery.intentId,
    expectedLeaseGeneration: delivery.leaseGeneration,
    state: 'failed',
    recordedAt: '2026-04-02T04:00:00.000Z',
    providerReceiptRef: kept,
  });
  assert.equal(refused.kind, 'fenced', 'an acceptance is not replaced by a refusal');
  // So is an acceptance that names another receipt for the same send.
  const different = await reconcile({
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: setup.run.runId,
    intentId: delivery.intentId,
    expectedLeaseGeneration: delivery.leaseGeneration,
    state: 'accepted',
    recordedAt: '2026-04-02T04:10:00.000Z',
    providerReceiptRef: 'receipt.fixture.other',
  });
  assert.equal(different.kind, 'fenced', 'a second receipt is not the receipt already recorded');

  const stored = setup.world.deliveries[0] as OutreachDelivery;
  assert.equal(stored.state, 'accepted');
  assert.equal(stored.providerReceiptRef, kept);
  assert.equal(stored.lastAttemptAt, PROPOSED_AT, 'the send attempt time is the send\'s, not a lookup\'s');

  // A recovered fact on an unresolved send is recorded at the moment it was learned, and only the
  // reconciliation's own cursor moves: the send was not attempted again.
  (setup.world.deliveries as OutreachDelivery[])[0] = {
    ...delivery,
    state: 'unknown',
    requiresReconciliation: true,
    lastAttemptAt: PROPOSED_AT,
  };
  const recovered = await reconcile({
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: setup.run.runId,
    intentId: delivery.intentId,
    expectedLeaseGeneration: delivery.leaseGeneration,
    state: 'accepted',
    recordedAt: '2026-04-02T05:00:00.000Z',
    providerReceiptRef: 'receipt.fixture.recovered',
  });
  assert.equal(recovered.kind, 'recorded');
  const settled = setup.world.deliveries[0] as OutreachDelivery;
  assert.equal(settled.lastAttemptAt, PROPOSED_AT, 'a recovered receipt does not look like a new attempt');
  assert.equal(settled.reconciliationAttemptedAt, '2026-04-02T05:00:00.000Z', 'the observation time is recorded');
});

test('a sweep that loses the stamp leaves the key to whoever moved it', async () => {
  const setup = unknownSend();
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const base = new FakeCoordinationStore(setup.world, setup.ids);
  // Another sweep stamped this row after the page was read, so this one's stamp cannot land.
  const overtaken: CoordinationStore = {
    transaction: (companyId, work) =>
      base.transaction(companyId, (scope) =>
        work({
          ...scope,
          coordination: {
            ...scope.coordination,
            deliveries: { ...scope.coordination.deliveries, markReconciliationAttempt: async () => false },
          },
        }),
      ),
  };
  const deps = depsFor({
    store: overtaken,
    clock: setup.clock,
    ids: setup.ids,
    transport: refusingTransport(setup.world, { [delivery.sendKey]: 'receipt.fixture.overtaken' }),
  });

  const report = await runMaintenance(deps, COMPANY);
  assert.equal(report.reconciled, 0, 'nothing is settled on a row another sweep owns');
  assert.deepEqual(setup.world.lookups, [], 'the provider is not asked about a key this sweep could not stamp');
  const stored = setup.world.deliveries[0] as OutreachDelivery;
  assert.equal(stored.state, 'unknown', 'the row keeps the state it had');
  assert.equal(stored.reconciliationAttemptedAt, undefined, 'and the cursor it had');
  assert.equal(
    setup.world.audits.filter((row) => row.kind === 'operator_review_opened').length,
    0,
    'no review is opened over another sweep\'s row',
  );
});

// -------------------------------------------- finding 3: a fair, durable reconciliation sweep

/** A send nobody can settle: the ledger has no file and does not claim to hold every send. */
function persistentUnknown(world: World, ids: SequentialIds, index: number): CoordinationRun {
  const caseId = `00000000-0000-4000-8000-0000000c${index.toString().padStart(4, '0')}`;
  (world.cases as CoordinationCaseGateState[]).push(openCase(caseId));
  const run = runDocument({
    runId: ids.uuid(),
    caseId,
    status: 'running',
    grantId: `00000000-0000-4000-8000-0000000d${index.toString().padStart(4, '0')}`,
  });
  (world.runs as CoordinationRun[]).push(run);
  const task = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...task);
  (world.deliveries as OutreachDelivery[]).push({
    ...deliveryDocument({
      run,
      intentId: `00000000-0000-4000-8000-0000000e${index.toString().padStart(4, '0')}`,
      taskId: task[0]!.taskId,
      grantId: run.grantId ?? '',
      proposalId: ids.uuid(),
    }),
    // An old send whose own attempt time never moves again.
    preparedAt: '2026-04-01T00:00:00.000Z',
    lastAttemptAt: '2026-04-01T00:05:00.000Z',
    state: 'unknown',
    requiresReconciliation: true,
  });
  return run;
}

test('a newer send with an authoritative receipt is reached behind 25 persistent unknowns', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  for (let index = 0; index < 25; index += 1) persistentUnknown(world, ids, index);

  // The newer inquiry, whose key the provider can settle. Its intent id sorts after the older
  // rows, so only the queue's ordering can bring it into the page.
  const newerCase = '00000000-0000-4000-8000-0000000cffff';
  (world.cases as CoordinationCaseGateState[]).push(openCase(newerCase));
  const newerRun = runDocument({
    runId: ids.uuid(),
    caseId: newerCase,
    status: 'running',
    grantId: '00000000-0000-4000-8000-0000000dffff',
  });
  (world.runs as CoordinationRun[]).push(newerRun);
  const newerTask = taskDocuments({ run: newerRun, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...newerTask);
  const newer: OutreachDelivery = {
    ...deliveryDocument({
      run: newerRun,
      intentId: '00000000-0000-4000-8000-0000000effff',
      taskId: newerTask[0]!.taskId,
      grantId: newerRun.grantId ?? '',
      proposalId: ids.uuid(),
    }),
    preparedAt: '2026-04-02T01:00:00.000Z',
    lastAttemptAt: '2026-04-02T01:05:00.000Z',
    state: 'unknown',
    requiresReconciliation: true,
  };
  (world.deliveries as OutreachDelivery[]).push(newer);

  const clock = new FixedClock();
  // A ledger that has the newer receipt and no file for the older keys, without claiming to
  // account for every send: an absent key stays unresolved, which is what makes those rows
  // persistent across sweeps.
  const transport: OutreachTransportPort = {
    transportId: 'fixture-transport',
    guarantees: { idempotentSend: true, lookupSupported: true },
    send: async () => {
      throw new Error('the sweep never sends');
    },
    lookup: async (input) => {
      world.lookups.push(input.sendKey);
      return input.sendKey === newer.sendKey
        ? { kind: 'found', providerReceiptRef: 'receipt.fixture.newer', acceptedAt: NOW }
        : { kind: 'not_found' };
    },
  };

  // First sweep: the page is the 25 older unknowns. Each lookup proves nothing, so each row is
  // stamped and left in review — and the newer send is not in the page at all.
  const first = await runMaintenance(
    depsFor({ store: new FakeCoordinationStore(world, ids), clock, ids, transport }),
    COMPANY,
  );
  assert.equal(first.reconciled, 0, 'the first page settles nothing, which is why fairness matters');
  assert.equal(world.lookups.includes(newer.sendKey), false, 'the older unknowns occupy the whole first page');
  assert.equal(world.deliveries.find((row) => row.intentId === newer.intentId)?.state, 'unknown');
  const stamped = world.deliveries.filter((row) => row.reconciliationAttemptedAt !== undefined);
  assert.equal(stamped.length, 25, 'every row the sweep asked about is stamped');
  assert.equal(
    world.deliveries.every((row) => row.lastAttemptAt !== NOW),
    true,
    'the sweep never writes the send attempt time',
  );

  // Restart: a new process and a new store over the same durable rows. The stamped rows are
  // behind the rows nobody has tried, so the newer send is read first and its receipt settles it.
  const second = await runMaintenance(
    depsFor({ store: new FakeCoordinationStore(world, ids), clock: new FixedClock(), ids, transport }),
    COMPANY,
  );
  assert.equal(world.lookups.includes(newer.sendKey), true, 'the newer send is looked up on the next sweep');
  const settled = world.deliveries.find((row) => row.intentId === newer.intentId);
  assert.equal(settled?.state, 'accepted', 'the authoritative receipt is recorded');
  assert.equal(settled?.acknowledgedAt, NOW);
  assert.equal(settled?.providerReceiptRef, 'receipt.fixture.newer');
  assert.ok(second.reconciled >= 1, 'the sweep reports the settlement it made');

  // The older unknowns keep their outcome, and each review is opened once and never again.
  const opened = world.audits.filter((row) => row.kind === 'operator_review_opened');
  assert.equal(opened.length, 25, 'each persistent unknown opened its review once');
  const olderRows = world.deliveries.filter((row) => row.intentId !== newer.intentId);
  assert.equal(olderRows.every((row) => row.state === 'unknown'), true, 'nothing was invented for a key with no file');
});

test('the reconciliation cursor rotates deterministically, oldest first', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const rows: OutreachDelivery[] = [];
  for (let index = 0; index < 3; index += 1) {
    const run = persistentUnknown(world, ids, index);
    rows.push(world.deliveries.find((row) => row.runId === run.runId) as OutreachDelivery);
  }
  (world.deliveries as OutreachDelivery[])[0] = { ...rows[0]!, reconciliationAttemptedAt: '2026-04-02T00:30:00.000Z' };
  (world.deliveries as OutreachDelivery[])[1] = { ...rows[1]!, reconciliationAttemptedAt: '2026-04-02T00:10:00.000Z' };

  const store = new FakeCoordinationStore(world, ids);
  const page = await store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.listUnresolved(COMPANY, NOW, 2),
  );
  assert.deepEqual(
    page.map((row) => row.intentId),
    [rows[2]!.intentId, rows[1]!.intentId],
    'never-tried first, then the oldest attempt, with the intent id breaking ties',
  );

  // The stamp is fenced by the generation the sweep read: a stale one changes nothing.
  const stale = await store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.markReconciliationAttempt({
      companyId: COMPANY,
      intentId: rows[2]!.intentId,
      expectedLeaseGeneration: rows[2]!.leaseGeneration + 1,
      attemptedAt: NOW,
    }),
  );
  assert.equal(stale, false, 'a stamp at another generation is refused');
  const stamped = await store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.markReconciliationAttempt({
      companyId: COMPANY,
      intentId: rows[2]!.intentId,
      expectedLeaseGeneration: rows[2]!.leaseGeneration,
      attemptedAt: NOW,
    }),
  );
  assert.equal(stamped, true);
  // A page that read no cursor saw NULL while the row was unstamped, and this page's own clock is
  // later, so time alone would let it rewrite the row. The cursor it read is the fence: a page that
  // saw NULL cannot stamp a row another sweep has already moved.
  const stalePage = await store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.markReconciliationAttempt({
      companyId: COMPANY,
      intentId: rows[2]!.intentId,
      expectedLeaseGeneration: rows[2]!.leaseGeneration,
      attemptedAt: '2026-04-02T01:40:00.000Z',
    }),
  );
  assert.equal(stalePage, false, 'a page that saw no cursor cannot stamp a row another sweep already moved');
  // A page that holds the cursor the row now carries may stamp it again, but never backwards.
  const backwards = await store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.markReconciliationAttempt({
      companyId: COMPANY,
      intentId: rows[2]!.intentId,
      expectedLeaseGeneration: rows[2]!.leaseGeneration,
      expectedReconciliationAttemptedAt: NOW,
      attemptedAt: '2026-04-02T01:20:00.000Z',
    }),
  );
  assert.equal(backwards, false, 'a stamp older than the stored cursor is refused');
  const rotate = await store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.listUnresolved(COMPANY, NOW, 2),
  );
  assert.deepEqual(
    rotate.map((row) => row.intentId),
    [rows[1]!.intentId, rows[0]!.intentId],
    'the row that was just tried moves behind the ones that were not',
  );

  // A row the sweep could not settle keeps its send timeline: the cursor is all that moved.
  const rotated = world.deliveries.find((row) => row.intentId === rows[2]!.intentId);
  assert.equal(rotated?.lastAttemptAt, rows[2]!.lastAttemptAt, 'the send attempt time is untouched');
  assert.equal(rotated?.notBefore, rows[2]!.notBefore);
  assert.equal(rotated?.state, 'unknown');
});

test('the sweep never re-settles a case an operator already reconciled', async () => {
  const setup = unknownSend();
  const delivery = setup.world.deliveries[0] as OutreachDelivery;
  const refusal = 'receipt.fixture.operator-first';
  const deps = depsOver(setup, refusingTransport(setup.world, { [delivery.sendKey]: refusal }));

  const scoped = await reconcileCaseEffects(deps, COMPANY, CASE_ID);
  assert.equal(scoped.reconciled, 1);
  const swept = await runMaintenance(deps, COMPANY);
  assert.equal(swept.reconciled, 0, 'the sweep does not re-settle what the operator already settled');
  assert.equal(setup.world.audits.filter((row) => row.kind === 'send_failed').length, 1);
  assert.equal(
    setup.world.audits.filter((row) => row.kind === 'operator_review_opened').length,
    1,
    'the operator\'s settlement opened the review once',
  );
});
