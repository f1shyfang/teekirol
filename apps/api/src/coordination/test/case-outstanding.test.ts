import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  caseSchema,
  coordinationRunSchema,
  outreachConsentSchema,
  outreachDeliverySchema,
  outreachEvidenceSchema,
  outreachPublicationSchema,
  type CoordinationRun,
  type CoordinationScope,
  type CoordinationStore,
  type OutreachConsent,
  type OutreachDelivery,
  type OutreachEvidence,
  type OutreachPublication,
} from '@teekirol/shared-types';
import type {
  CoordinationCoordinator,
  ProposeInquiryResult,
} from '@teekirol/workflow-engine/coordination';

import type { ConciergeConfig } from '../../concierge/config.js';
import { loadConciergeConfig } from '../../concierge/config.js';
import { CoordinationService, merchantEffectBlocker } from '../service.js';

/**
 * The case-wide rules the API applies to a merchant send.
 *
 * These tests read the records the API projects and nothing else: no database, no network
 * and no transport. `listOutstandingForCase` is modelled as the one answer that decides
 * whether an effect is still outstanding, because that is the boundary the API relies on.
 */

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOW = '2026-04-02T03:00:00.000Z';
const VERIFICATION_CODE = '123456';
const OPERATOR_TOKEN = 'operator-token-for-the-case-outstanding-tests-0123456789';
const RELAY_SECRET = 'relay-secret-for-the-case-outstanding-tests-0123456789';
const MERCHANT_SECRET = 'merchant-secret-for-the-case-outstanding-tests-012345678';
const OPERATOR_ID = 'aaaaaaaa-0000-4000-8000-0000000000aa';

function fixtureDocument(relativePath: string): Record<string, unknown> {
  const packageJson = require.resolve('@teekirol/shared-types/package.json');
  const path = join(dirname(packageJson), 'fixtures', 'v1', 'valid', relativePath);
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function testConfig(extra: Record<string, string> = {}): ConciergeConfig {
  return loadConciergeConfig({
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/case_outstanding_test',
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_FIXTURE_DIR: mkdtempSync(join(tmpdir(), 'case-outstanding-')),
    CONCIERGE_TEAM_ENABLED: 'true',
    CONCIERGE_TEAM_RELAY_SECRET: RELAY_SECRET,
    CONCIERGE_TEAM_MERCHANT_SECRET: MERCHANT_SECRET,
    ...extra,
  });
}

/** The case the customer gates read, from the shipped fixture. */
function caseDocument(overrides: Record<string, unknown> = {}) {
  return caseSchema.parse({
    ...fixtureDocument('case.booking-change-open.json'),
    ...overrides,
  });
}

function consentWith(status: OutreachConsent['status']): OutreachConsent {
  return outreachConsentSchema.parse({
    ...fixtureDocument('outreach-consent.step-free-entry.json'),
    status,
    ...(status === 'active' ? { consentedAt: '2026-04-02T01:12:00.000Z' } : {}),
    ...(status === 'revoked' ? { revokedAt: '2026-04-02T02:00:00.000Z' } : {}),
  });
}

function deliveryWith(overrides: Record<string, unknown> = {}): OutreachDelivery {
  return outreachDeliverySchema.parse({
    ...fixtureDocument('outreach-delivery.prepared.json'),
    ...overrides,
  });
}

function runWith(overrides: Record<string, unknown> = {}): CoordinationRun {
  return coordinationRunSchema.parse({
    contractVersion: '1.0',
    runId: 'dddddddd-0000-4000-8000-000000000101',
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    requestId: 'coordination.request.step-free-entry.0001',
    requestDigest: 'sha256:7562e7f5740c8655a0224afde7a4054772fad3fdfe79a3061e6c2d19eab8bcce',
    templateId: 'outreach.merchant-question',
    templateVersion: '1.0.0',
    status: 'waiting',
    revision: 1,
    deadline: '2026-04-03T01:10:00.000Z',
    createdAt: '2026-04-02T01:11:00.000Z',
    updatedAt: '2026-04-02T01:13:00.000Z',
    ...overrides,
  });
}

function evidenceWith(): OutreachEvidence {
  return outreachEvidenceSchema.parse(fixtureDocument('outreach-evidence.merchant-answer.json'));
}

function legacyPublication(): OutreachPublication {
  const base = fixtureDocument('outreach-publication.attributed-answer.json');
  // A publication recorded before the received time was kept with it.
  delete base.answeredAt;
  return outreachPublicationSchema.parse(base);
}

interface Recorded {
  readonly consent: OutreachConsent | null;
  readonly run: CoordinationRun | null;
  readonly delivery: OutreachDelivery | null;
  readonly outstanding: readonly OutreachDelivery[];
  readonly evidence: readonly OutreachEvidence[];
  readonly publication: OutreachPublication | null;
}

type ProjectedState = 'pending' | 'waiting_on_merchant' | 'answered' | 'cancelled' | 'needs_review';

/**
 * What the coordinator itself answers, when a test needs its decision.
 *
 * The API is the layer under test, so a call that reaches the coordinator is recorded here
 * and answered with the outcome the test is about. Nothing stubbed here decides anything the
 * API claims: the coordinator's answer is the outcome the API reports.
 */
interface Scripts {
  /** The case the customer gates read. Absent models a case that is not available. */
  readonly serviceCase?: ReturnType<typeof caseDocument>;
  /** The coordinator's answer to a propose, given the request id the API sent. */
  readonly propose?: (input: { readonly requestId: string }) => ProposeInquiryResult;
  /** The coordinator's case-scoped pass: what it settled, and what the case holds after it. */
  readonly reconcile?: {
    readonly reconciled: number;
    readonly outstandingAfter?: readonly OutreachDelivery[];
  };
}

/**
 * The service over recorded rows.
 *
 * The scenario states what the coordinator's case-wide query returns and what the rows say;
 * the test observes what the API does with them. The coordinator's sweep and maintenance are
 * deliberately not stubbed into anything that could pass for the answer.
 */
function serviceWith(
  recorded: Recorded,
  projectionCaseState: ProjectedState = 'waiting_on_merchant',
  scripts: Scripts = {},
) {
  // A case-scoped pass may change what the case holds, so the rows the query answers from are
  // held in a mutable binding rather than the scenario's own object.
  let rows = recorded;
  const scope = {
    coordination: {
      consents: {
        findForCase: async () => rows.consent,
        findByProposal: async () => rows.consent,
      },
      runs: { findLatestForCase: async () => rows.run },
      deliveries: {
        findForRun: async () => rows.delivery,
        listOutstandingForCase: async () => rows.outstanding,
      },
      evidence: {
        listForRun: async () => rows.evidence,
        findById: async () => rows.evidence[0] ?? null,
      },
      publications: { findForRun: async () => rows.publication },
    },
  } as unknown as CoordinationScope;

  const store: CoordinationStore = {
    transaction: async (_companyId, work) => work(scope),
  };
  const coordinator = {
    status: async () => ({
      caseState: projectionCaseState,
      reason: 'the records say so',
      ...(rows.publication?.answer === undefined ? {} : { answer: rows.publication.answer }),
      ...(rows.publication?.attribution === undefined
        ? {}
        : { attribution: rows.publication.attribution }),
      pendingEffect: false,
    }),
    propose: async (input: { readonly requestId: string }) => {
      if (scripts.propose === undefined) throw new Error('this scenario starts no inquiry');
      return scripts.propose(input);
    },
    reconcileCase: async () => {
      const script = scripts.reconcile;
      if (script === undefined) throw new Error('an operator view must not reconcile anything');
      if (script.outstandingAfter !== undefined) rows = { ...rows, outstanding: script.outstandingAfter };
      return { reconciled: script.reconciled };
    },
    maintenance: async () => {
      throw new Error('an operator action must not run a maintenance pass');
    },
    runDueWork: async () => 0,
  } as unknown as CoordinationCoordinator;

  const config = testConfig();
  const published: string[] = [];
  const service = new CoordinationService({
    config,
    coordinator,
    store,
    directory: {
      current: async () => null,
      resolve: async () => null,
      destination: async () => null,
    },
    // No case means no transcript projection, which is not what these tests are about.
    cases: { readCase: async () => scripts.serviceCase ?? null },
    publishMessage: async (message) => {
      published.push(message.messageId);
    },
    clock: { now: () => NOW },
    log: () => undefined,
  });
  return { service, config, published };
}

function contextFor(config: ConciergeConfig) {
  return {
    companyId: config.companyId,
    caseId: CASE_ID,
    actorId: 'aaaaaaaa-0000-4000-8000-000000000001',
    verificationId: 'bbbbbbbb-0000-4000-8000-000000000001',
    verifiedAt: NOW,
    sessionBinding: 'sb:4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b',
  };
}

/** The coordinator's own case-wide query, with the arguments it was called with recorded. */
function coordinationOf(outstanding: readonly OutreachDelivery[]) {
  const calls: { companyId: string; caseId: string }[] = [];
  const coordination = {
    deliveries: {
      listOutstandingForCase: async (companyId: string, caseId: string) => {
        calls.push({ companyId, caseId });
        return outstanding;
      },
    },
  } as unknown as CoordinationScope['coordination'];
  return { coordination, calls };
}

/** A scope whose case-wide query answers with these sends. */
function coordinationScopeWith(outstanding: readonly OutreachDelivery[]): CoordinationScope {
  return { coordination: coordinationOf(outstanding).coordination } as CoordinationScope;
}

test('release waits for an effect the case-wide query still holds', async () => {
  const query = coordinationOf([deliveryWith({ state: 'in_flight' })]);
  const blocker = await merchantEffectBlocker({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    coordination: query.coordination,
  });

  assert.deepEqual(query.calls, [{ companyId: COMPANY_ID, caseId: CASE_ID }]);
  assert.ok(blocker !== null, 'an unresolved send blocks the release');
  assert.match(blocker, /outreach\.send-team-20260402-1/);
  assert.match(blocker, /Reconcile the case before releasing it/);
});

test('a cancelled run cannot release a case whose send may have left', async () => {
  // Cancelling an inquiry moves the run and leaves its delivery where it was. The release
  // decision reads the case-wide query, so the run's own status is never an input: an
  // effect that may still land keeps the case.
  const blocker = await merchantEffectBlocker({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    coordination: coordinationOf([
      deliveryWith({ state: 'unknown', requiresReconciliation: true }),
    ]).coordination,
  });

  assert.ok(blocker !== null);
  assert.match(blocker, /unknown and not resolved/);
});

test('a settled case is released: no send, an acknowledgement or a proven absence', async () => {
  // The query excludes what cannot be an effect, so an empty answer is the whole decision.
  const blocker = await merchantEffectBlocker({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    coordination: coordinationOf([]).coordination,
  });

  assert.equal(blocker, null);
});

test('the operator console reports an effect the earlier run left behind', async () => {
  const { service } = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'waiting' }),
    // The latest run's own send was acknowledged, so on its own the case looks settled.
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [
      deliveryWith({
        intentId: 'eeeeeeee-0000-4000-8000-000000000223',
        runId: 'dddddddd-0000-4000-8000-000000000201',
        sendKey: 'outreach.send-team-20260401-9',
        state: 'unknown',
        requiresReconciliation: true,
      }),
    ],
    evidence: [],
    publication: null,
  });

  const view = await service.operatorView(CASE_ID);

  assert.ok(view !== null);
  assert.equal(view.pendingEffect, true, 'the pending effect is the earlier run send');
  assert.equal(view.deliveryState, 'unknown');
  assert.equal(view.canReconcile, true);
  assert.ok(view.releaseBlockedReason !== null);
  assert.match(view.releaseBlockedReason, /outreach\.send-team-20260401-9/);
});

test('an inquiry that closed cannot open a second question while a send is unresolved', async () => {
  const closed: Recorded = {
    consent: consentWith('revoked'),
    run: runWith({ status: 'cancelled' }),
    delivery: null,
    outstanding: [],
    evidence: [],
    publication: null,
  };

  const settled = serviceWith(closed, 'cancelled');
  const offered = await settled.service.view(contextFor(settled.config));
  assert.equal(offered.available, true, 'the customer may ask again after a closed inquiry');

  const unresolved = serviceWith(
    { ...closed, outstanding: [deliveryWith({ state: 'in_flight' })] },
    'cancelled',
  );
  const withheld = await unresolved.service.view(contextFor(unresolved.config));
  assert.equal(withheld.available, false, 'no fresh question while a send may still land');
  assert.match(withheld.availableDetail ?? '', /still confirming/);
});

test('a published answer keeps the received time the publication recorded', async () => {
  // The evidence row is gone past retention; the publication keeps the answer and its time,
  // so a customer who reconnects still sees when the merchant answered.
  const { service, config } = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'answered' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [],
    publication: outreachPublicationSchema.parse({
      ...fixtureDocument('outreach-publication.attributed-answer.json'),
      evidenceId: undefined,
      answeredAt: '2026-04-02T02:40:05.000Z',
    }),
  }, 'answered');

  const view = await service.view(contextFor(config));

  assert.equal(view.status?.state, 'answered');
  assert.equal(view.status?.answer?.value, 'yes');
  assert.equal(view.status?.answer?.answeredAt, '2026-04-02T02:40:05.000Z');
});

test('the publication time wins, and a legacy publication falls back to retained evidence', async () => {
  const both = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'answered' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [evidenceWith()],
    publication: outreachPublicationSchema.parse({
      ...fixtureDocument('outreach-publication.attributed-answer.json'),
      answeredAt: '2026-04-02T02:40:05.000Z',
    }),
  }, 'answered');
  const fromPublication = await both.service.view(contextFor(both.config));
  assert.equal(fromPublication.status?.answer?.answeredAt, '2026-04-02T02:40:05.000Z');

  const legacy = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'answered' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [evidenceWith()],
    publication: legacyPublication(),
  }, 'answered');
  const fromEvidence = await legacy.service.view(contextFor(legacy.config));
  assert.equal(fromEvidence.status?.answer?.answeredAt, '2026-04-02T02:40:00.000Z');

  // Neither record survives: the panel keeps the outcome and reports no time rather than
  // inventing one.
  const purged = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'answered' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [],
    publication: outreachPublicationSchema.parse({
      ...fixtureDocument('outreach-publication.attributed-answer.json'),
      evidenceId: undefined,
      answeredAt: undefined,
    }),
  }, 'answered');
  const withoutTime = await purged.service.view(contextFor(purged.config));
  assert.equal(withoutTime.status?.answer, null);
});

test('an answered publication takes only the evidence it names', async () => {
  // The publication names one evidence row, and retention kept a different accepted answer of
  // the same run. Another answer's received time is not this publication's, so the panel
  // reports no time rather than borrowing it.
  const { service, config } = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'answered' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [
      outreachEvidenceSchema.parse({
        ...fixtureDocument('outreach-evidence.merchant-answer.json'),
        evidenceId: 'eeeeeeee-0000-4000-8000-000000000999',
        intentId: 'eeeeeeee-0000-4000-8000-000000000998',
        receivedAt: '2026-04-02T03:10:00.000Z',
        recordedAt: '2026-04-02T03:10:05.000Z',
      }),
      evidenceWith(),
    ],
    publication: legacyPublication(),
  }, 'answered');

  const view = await service.view(contextFor(config));

  // Two accepted answers of the same run survive retention. The publication names the second,
  // so its time is the one the panel reports; the other row's later time is never chosen.
  assert.equal(view.status?.answer?.answeredAt, '2026-04-02T02:40:00.000Z');

  const otherOnly = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'answered' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [
      outreachEvidenceSchema.parse({
        ...fixtureDocument('outreach-evidence.merchant-answer.json'),
        evidenceId: 'eeeeeeee-0000-4000-8000-000000000999',
        intentId: 'eeeeeeee-0000-4000-8000-000000000998',
        receivedAt: '2026-04-02T03:10:00.000Z',
        recordedAt: '2026-04-02T03:10:05.000Z',
      }),
    ],
    publication: legacyPublication(),
  }, 'answered');

  const withoutItsOwn = await otherOnly.service.view(contextFor(otherOnly.config));
  assert.equal(withoutItsOwn.status?.answer, null, 'a different answer never dates the publication');
});

test('a replayed initiation reaches the coordinator even while a send is unresolved', async () => {
  // The closed inquiry still holds an effect nobody has settled. The coordinator answers a
  // repeat of the request id that produced it under the case lock; a pre-check here would
  // refuse the replay before that answer could be read.
  const stored = consentWith('revoked');
  const requests: string[] = [];
  const { service, config } = serviceWith({
    consent: stored,
    run: runWith({ status: 'cancelled' }),
    delivery: null,
    outstanding: [deliveryWith({ state: 'in_flight' })],
    evidence: [],
    publication: null,
  }, 'cancelled', {
    serviceCase: caseDocument(),
    propose: (input) => {
      requests.push(input.requestId);
      return {
        kind: 'closed',
        proposalId: stored.proposalId,
        status: 'revoked',
        terms: stored.terms,
        consentDigest: stored.consentDigest,
        expiresAt: stored.terms.expiresAt,
        reason: 'the consent for this request was revoked',
      };
    },
  });

  const result = await service.propose(contextFor(config), 'coordination.request.step-free-entry.0001');

  assert.deepEqual(requests, ['coordination.request.step-free-entry.0001']);
  assert.equal(result.outcome, 'stale');
  assert.equal(result.detail, 'That approval is closed. Ask again to see fresh terms.');
});

test('a granted approval that lapsed is reported closed without denying its send', async () => {
  // The consent row is still `active` because maintenance has not marked it expired. The
  // coordinator answers the replay as closed, and the copy does not claim the send never left.
  const stored = consentWith('active');
  const { service, config } = serviceWith({
    consent: stored,
    run: runWith({ status: 'waiting' }),
    delivery: null,
    outstanding: [],
    evidence: [],
    publication: null,
  }, 'waiting_on_merchant', {
    serviceCase: caseDocument(),
    propose: () => ({
      kind: 'closed',
      proposalId: stored.proposalId,
      status: 'expired',
      terms: stored.terms,
      consentDigest: stored.consentDigest,
      expiresAt: stored.terms.expiresAt,
      reason: 'this request expired before it was decided, so nothing was sent',
    }),
  });

  const result = await service.propose(contextFor(config), 'coordination.request.step-free-entry.0002');

  assert.equal(result.outcome, 'stale');
  assert.equal(result.detail, 'That approval expired. Ask again to see fresh terms.');
  assert.doesNotMatch(result.detail, /nothing was sent/i);
});

test('a new question beside an unresolved send says what is unconfirmed', async () => {
  const { service, config } = serviceWith({
    consent: consentWith('revoked'),
    run: runWith({ status: 'cancelled' }),
    delivery: null,
    outstanding: [deliveryWith({ state: 'unknown', requiresReconciliation: true })],
    evidence: [],
    publication: null,
  }, 'cancelled', {
    serviceCase: caseDocument(),
    propose: () => ({
      kind: 'refused',
      reason:
        'an earlier message for this case may have been sent and must be reconciled before a new inquiry starts',
    }),
  });

  const result = await service.propose(contextFor(config), 'coordination.request.step-free-entry.0003');

  assert.equal(result.outcome, 'blocked');
  assert.match(result.detail, /still confirming an earlier message to this merchant/);
  assert.doesNotMatch(result.detail, /nothing was sent/i);
});

test('the operator check reports the settlement its own pass won', async () => {
  const unresolved: Recorded = {
    consent: consentWith('active'),
    run: runWith({ status: 'waiting' }),
    delivery: deliveryWith({ state: 'unknown', requiresReconciliation: true }),
    outstanding: [deliveryWith({ state: 'unknown', requiresReconciliation: true })],
    evidence: [],
    publication: null,
  };

  const settled = serviceWith(unresolved, 'waiting_on_merchant', {
    reconcile: { reconciled: 1, outstandingAfter: [] },
  });
  const written = await settled.service.operatorReconcile({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.ok(written !== null);
  assert.deepEqual(written.reconciliation, {
    caseId: CASE_ID,
    outstandingBefore: 1,
    outstandingAfter: 0,
    reconciled: 1,
  });
  assert.equal(written.canReconcile, false, 'the view is read after the pass');
});

test('a send something else settled is not counted as this operator settlement', async () => {
  // The case went from one unresolved send to none while the operator was looking at it, and
  // the coordinator's pass wrote no receipt of its own. The difference between the records is
  // not this click's settlement, so the count stays at zero and the notice can say so.
  const concurrentlySettled = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'waiting' }),
    delivery: deliveryWith({ state: 'unknown', requiresReconciliation: true }),
    outstanding: [deliveryWith({ state: 'unknown', requiresReconciliation: true })],
    evidence: [],
    publication: null,
  }, 'waiting_on_merchant', {
    reconcile: { reconciled: 0, outstandingAfter: [] },
  });

  const result = await concurrentlySettled.service.operatorReconcile({
    caseId: CASE_ID,
    actorId: OPERATOR_ID,
  });

  assert.ok(result !== null);
  assert.equal(result.reconciliation.reconciled, 0);
  assert.equal(result.reconciliation.outstandingBefore, 1);
  assert.equal(result.reconciliation.outstandingAfter, 0);
});

test('release stays guarded with new work switched off', async () => {
  // The team flow being off stops new inquiries; it is not evidence that an effect already
  // dispatched cannot land, so the release interlock still reads the case's own records.
  const service = new CoordinationService({
    config: testConfig({ CONCIERGE_TEAM_ENABLED: 'false' }),
    coordinator: {} as CoordinationCoordinator,
    store: {
      transaction: async (_companyId, work) => work(coordinationScopeWith([deliveryWith({ state: 'in_flight' })])),
    },
    directory: { current: async () => null, resolve: async () => null, destination: async () => null },
    cases: { readCase: async () => null },
    publishMessage: async () => undefined,
    clock: { now: () => NOW },
    log: () => undefined,
  });

  const blocker = await service.releaseBlocker(CASE_ID);

  assert.ok(blocker !== null);
  assert.match(blocker, /outreach\.send-team-20260402-1/);
});

test('the operator check keeps a send it could not prove', async () => {
  const unresolved = deliveryWith({ state: 'review', requiresReconciliation: true });
  const { service } = serviceWith({
    consent: consentWith('active'),
    run: runWith({ status: 'needs_review' }),
    delivery: unresolved,
    outstanding: [unresolved],
    evidence: [],
    publication: null,
  }, 'needs_review', {
    reconcile: { reconciled: 0, outstandingAfter: [unresolved] },
  });

  const result = await service.operatorReconcile({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.ok(result !== null);
  assert.equal(result.reconciliation.reconciled, 0);
  assert.equal(result.reconciliation.outstandingAfter, 1);
  assert.equal(result.pendingEffect, true);
});
