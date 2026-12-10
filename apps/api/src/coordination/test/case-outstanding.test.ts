import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  caseSchema,
  coordinationAuditEventSchema,
  coordinationReviewCauses,
  coordinationRunSchema,
  outreachConsentSchema,
  outreachDeliverySchema,
  outreachEvidenceSchema,
  outreachPublicationSchema,
  type CoordinationAuditEvent,
  type CoordinationCaseGateState,
  type CoordinationReviewCause,
  type CoordinationRun,
  type CoordinationScope,
  type CoordinationStore,
  type OutreachConsent,
  type OutreachDelivery,
  type OutreachEvidence,
  type OutreachPublication,
} from '@teekirol/shared-types';
import type {
  CoordinationContentGuardPort,
  CoordinationCoordinator,
  OperatorReleaseResult,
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

/** The decision a benign guard records, as a deployment with a healthy ledger returns. */
const BENIGN_DECISION_ID = '11111111-1111-4111-8111-111111111111';

/**
 * The case gate the coordination writers read under the case row lock.
 *
 * Deciding a stored result re-reads the case and the run's current publication under that
 * lock, so the scoped fake answers it with an automation-owned, open case: the normal
 * workflow these tests observe. Like the rest of the fake store it decides nothing; the
 * guard decides the content.
 */
function coordinationCaseGate(): CoordinationCaseGateState {
  return {
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    status: 'open',
    ownerKind: 'automation',
    automationPaused: false,
    verificationId: 'bbbbbbbb-0000-4000-8000-000000000001',
    verificationStatus: 'verified',
    verificationExpiresAt: '2026-04-03T01:11:00.000Z',
    handoffOwnsCase: false,
  };
}

/**
 * The guard of a deployment whose ledger answers and whose policy allows this content.
 *
 * The boundaries require a guard, so the fake supplies one that allows: a scenario about
 * ownership, retention or a send is not a scenario about content policy.
 */
function benignContentGuard(): CoordinationContentGuardPort {
  return {
    guardReplyWithin: async () => ({ kind: 'allow', decisionId: BENIGN_DECISION_ID }),
    guardSendWithin: async () => ({ kind: 'allow', decisionId: BENIGN_DECISION_ID }),
    guardPublicationWithin: async () => ({ kind: 'allow', decisionId: BENIGN_DECISION_ID }),
  };
}

interface Recorded {
  readonly consent: OutreachConsent | null;
  readonly run: CoordinationRun | null;
  readonly delivery: OutreachDelivery | null;
  readonly outstanding: readonly OutreachDelivery[];
  readonly evidence: readonly OutreachEvidence[];
  readonly publication: OutreachPublication | null;
  /**
   * The run's coordination audit rows. The review cause lives here and nowhere else: it is
   * written once when the review opens and outlives the evidence and the send it was opened
   * for, which is what makes it the durable fact a resume can be decided on.
   */
  readonly audits?: readonly CoordinationAuditEvent[];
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
  /** The coordinator's answer to the operator's resume, when this scenario resumes. */
  readonly resume?: OperatorReleaseResult;
  /**
   * The coordinator's read-only resume preview, for the case the console selected.
   *
   * Null is an allowed answer and a string is its refusal. A scenario that reaches the preview
   * states it, because the console shows the coordinator's decision rather than a second copy
   * of the gate kept here.
   */
  readonly resumeBlocker?: string | null;
  /** Models a preview that cannot answer: the deployment has it, and reading it fails. */
  readonly resumeBlockerError?: string;
  /** False models a deployment whose merchant-inquiry flow is switched off. */
  readonly enabled?: boolean;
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
      cases: {
        gateState: async () => coordinationCaseGate(),
        lock: async () => coordinationCaseGate(),
      },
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
      audit: { listForRun: async () => rows.audits ?? [] },
    },
  } as unknown as CoordinationScope;

  const store: CoordinationStore = {
    transaction: async (_companyId, work) => work(scope),
  };
  const calls = {
    releases: [] as {
      readonly companyId: string;
      readonly caseId: string;
      readonly operatorId: string;
      readonly resume: boolean;
    }[],
    resumeBlocker: [] as { readonly companyId: string; readonly caseId: string }[],
    dueWork: 0,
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
    release: async (input: {
      readonly companyId: string;
      readonly caseId: string;
      readonly operatorId: string;
      readonly resume: boolean;
    }) => {
      calls.releases.push({
        companyId: input.companyId,
        caseId: input.caseId,
        operatorId: input.operatorId,
        resume: input.resume,
      });
      if (scripts.resume === undefined) throw new Error('this scenario resumes no inquiry');
      return scripts.resume;
    },
    runDueWork: async () => {
      calls.dueWork += 1;
      return 0;
    },
    resumeBlocker: async (input: { readonly companyId: string; readonly caseId: string }) => {
      calls.resumeBlocker.push({ companyId: input.companyId, caseId: input.caseId });
      if (scripts.resumeBlockerError !== undefined) throw new Error(scripts.resumeBlockerError);
      if (scripts.resumeBlocker === undefined) throw new Error('this scenario scripts no resume preview');
      return scripts.resumeBlocker;
    },
  } as unknown as CoordinationCoordinator;

  const config = testConfig(scripts.enabled === false ? { CONCIERGE_TEAM_ENABLED: 'false' } : {});
  const published: string[] = [];
  const service = new CoordinationService({
    config,
    coordinator,
    store,
    contentGuard: benignContentGuard(),
    directory: {
      current: async () => null,
      resolve: async () => null,
      destination: async () => null,
    },
    // No case means no transcript projection, which is not what these tests are about.
    cases: { readCase: async () => scripts.serviceCase ?? null },
    publishMessage: async (message) => {
      published.push(message.messageId);
      return message;
    },
    clock: { now: () => NOW },
    log: () => undefined,
  });
  return { service, config, published, calls };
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
    contentGuard: benignContentGuard(),
    directory: { current: async () => null, resolve: async () => null, destination: async () => null },
    cases: { readCase: async () => null },
    publishMessage: async () => null,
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

/**
 * The operator's deliberate resume of one case's held inquiry.
 *
 * A run a person stopped stays stopped — a settled receipt and a timely reply both leave it
 * in review — so the only way work continues is an operator asking the coordinator to re-open
 * it. These tests fix what the API decides before that request (who is refused, and what the
 * console offers) and what it reports after it, including the case where the coordinator's
 * own transition is what refuses.
 */

/** A run held for review with nothing this case left still outstanding. */
function resumableRecords(overrides: Partial<Recorded> = {}): Recorded {
  return {
    consent: consentWith('active'),
    run: runWith({ status: 'needs_review' }),
    delivery: deliveryWith({ state: 'accepted', acknowledgedAt: '2026-04-02T01:13:30.000Z' }),
    outstanding: [],
    evidence: [],
    publication: null,
    audits: [reviewOpened()],
    ...overrides,
  };
}

/**
 * The audit row written when the coordinator opens operator review.
 *
 * This is the only durable record of why a run is held: retention purges the evidence, so a
 * resume that read the remaining rows instead would call a purged conflict resumable.
 */
function reviewOpened(cause: CoordinationReviewCause | null = coordinationReviewCauses.sendUnsettled): CoordinationAuditEvent {
  return coordinationAuditEventSchema.parse({
    contractVersion: '1.0',
    eventId: 'eeeeeeee-0000-4000-8000-000000000201',
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    runId: 'dddddddd-0000-4000-8000-000000000101',
    occurredAt: '2026-04-02T01:20:00.000Z',
    kind: 'operator_review_opened',
    actorKind: 'service',
    reason: 'the send was never acknowledged, so a person decides what happens next',
    ...(cause === null ? {} : { detail: { cause } }),
  });
}

test('the console offers the resume only for a held inquiry with nothing in flight', async () => {
  // The preview reads the send gate under the case lock and allows this one.
  const eligible = serviceWith(resumableRecords(), 'needs_review', { resumeBlocker: null });
  const offered = await eligible.service.operatorView(CASE_ID);

  assert.ok(offered !== null);
  assert.equal(offered.canResume, true);
  assert.equal(offered.resumeBlockedReason, null);

  // The same run with a send that may still be in flight: the check comes first, then the
  // resume, so the control is not offered at all.
  const held = serviceWith(
    resumableRecords({
      delivery: deliveryWith({ state: 'unknown', requiresReconciliation: true }),
      outstanding: [deliveryWith({ state: 'unknown', requiresReconciliation: true })],
    }),
    'needs_review',
    { resumeBlocker: 'unresolved_effect: the case still holds a message that may have been sent' },
  );
  const withheld = await held.service.operatorView(CASE_ID);

  assert.ok(withheld !== null);
  assert.equal(withheld.canResume, false);
  assert.match(withheld.resumeBlockedReason ?? '', /may still be in flight/);
});

test('the console explains nothing outside operator review', async () => {
  // An answered, cancelled or waiting inquiry has no resume control to justify, so the section
  // reports no reason rather than repeating a rule at every state.
  for (const status of ['answered', 'cancelled', 'waiting'] as const) {
    const { service } = serviceWith(
      resumableRecords({
        run: runWith({ status }),
        ...(status === 'answered' ? { publication: legacyPublication() } : {}),
      }),
      status === 'answered' ? 'answered' : status === 'cancelled' ? 'cancelled' : 'waiting_on_merchant',
      {},
    );

    const view = await service.operatorView(CASE_ID);

    assert.ok(view !== null, status);
    assert.equal(view.canResume, false, status);
    assert.equal(view.resumeBlockedReason, null, `${status} states carry no rule copy`);
  }
});

test('a review a settled receipt cannot answer is never offered', async () => {
  // The review was opened for a reply nobody has interpreted. Retention may have purged the
  // evidence, so the durable cause is the fact that decides, not what happens to be left.
  const { service, calls } = serviceWith(
    resumableRecords({ audits: [reviewOpened(coordinationReviewCauses.replyQuarantined)] }),
    'needs_review',
    { resumeBlocker: 'review_not_resumable: the review was not opened for a send outcome' },
  );

  const view = await service.operatorView(CASE_ID);

  assert.ok(view !== null);
  assert.equal(view.canResume, false);
  assert.match(view.resumeBlockedReason ?? '', /receipt cannot settle/);

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.match(result.detail, /receipt cannot settle/);
  assert.deepEqual(calls.releases, [], 'an ineligible review never reaches the transition');
});

test('a review nobody recorded a cause for is never offered', async () => {
  const { service, calls } = serviceWith(resumableRecords({ audits: [] }), 'needs_review', {
    resumeBlocker: 'review_not_resumable: the review was not opened for a send outcome',
  });

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.match(result.detail, /receipt cannot settle/);
  assert.deepEqual(calls.releases, []);
});

test("the coordinator's own preview decides when the deployment has one", async () => {
  // The preview reads the send gate under the case lock, so its answer is what the console shows:
  // here the rows look eligible, and the gate says the policy changed.
  const previewed = serviceWith(resumableRecords(), 'needs_review', {
    resumeBlocker: 'policy_changed: the outreach policy is deny at v3',
  });

  const view = await previewed.service.operatorView(CASE_ID);

  assert.ok(view !== null);
  assert.equal(view.canResume, false);
  assert.equal(view.resumeBlockedReason, 'This feature is not enabled on this deployment.');
  assert.deepEqual(previewed.calls.resumeBlocker, [{ companyId: previewed.config.companyId, caseId: CASE_ID }]);
  const result = await previewed.service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });
  assert.equal(result.kind, 'refused');
  assert.deepEqual(previewed.calls.releases, []);

  // And when the preview allows it, the control is offered without the API second-guessing it.
  const allowed = serviceWith(
    resumableRecords({ audits: [] }),
    'needs_review',
    {
      resumeBlocker: null,
      resume: { kind: 'released', runId: 'dddddddd-0000-4000-8000-000000000101', state: 'running' },
    },
  );
  const offered = await allowed.service.operatorView(CASE_ID);
  assert.ok(offered !== null);
  assert.equal(offered.canResume, true);
  assert.equal(offered.resumeBlockedReason, null);
});

test('a preview that cannot answer withholds the control', async () => {
  const { service, calls } = serviceWith(resumableRecords(), 'needs_review', {
    resumeBlockerError: 'the store is unavailable',
  });

  const view = await service.operatorView(CASE_ID);

  assert.ok(view !== null);
  assert.equal(view.canResume, false);
  assert.match(view.resumeBlockedReason ?? '', /could not be checked/);
  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });
  assert.equal(result.kind, 'refused');
  assert.deepEqual(calls.releases, []);
});

test('the resume re-opens this case and wakes nothing else', async () => {
  const { service, config, calls, published } = serviceWith(resumableRecords(), 'waiting_on_merchant', {
    resumeBlocker: null,
    resume: { kind: 'released', runId: 'dddddddd-0000-4000-8000-000000000101', state: 'running' },
  });

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'resumed');
  if (result.kind !== 'resumed') return;
  // The coordinator's release is the transition, with this operator and resume on it.
  assert.deepEqual(calls.releases, [
    { companyId: config.companyId, caseId: CASE_ID, operatorId: OPERATOR_ID, resume: true },
  ]);
  // One case, one transition: no tenant-wide pass runs, so no other case is dispatched, and
  // nothing is projected into a transcript. A held answer is interpreted by the next
  // maintenance pass or the merchant's next signed reply.
  assert.equal(calls.dueWork, 0, 'a manual resume wakes no tenant-wide pass');
  assert.deepEqual(published, [], 'and projects nothing into a transcript');
  assert.equal(result.view.state, 'waiting_on_merchant');
});

test('a cancelled inquiry is never resumed', async () => {
  const { service, calls } = serviceWith(
    resumableRecords({ consent: consentWith('revoked'), run: runWith({ status: 'cancelled' }) }),
    'cancelled',
    { resume: { kind: 'released', runId: 'dddddddd-0000-4000-8000-000000000101', state: 'running' } },
  );

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.match(result.detail, /not waiting on a person/);
  assert.deepEqual(calls.releases, [], 'nothing cancelled reaches the transition');
  assert.equal(calls.dueWork, 0);
});

test('an inquiry whose result is published has nothing left to resume', async () => {
  const { service, calls } = serviceWith(
    resumableRecords({
      consent: consentWith('expired'),
      run: runWith({ status: 'answered' }),
      publication: legacyPublication(),
    }),
    'answered',
    {},
  );

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.match(result.detail, /not waiting on a person/);
  assert.deepEqual(calls.releases, []);
});

test('a held run that already published its result is not offered', async () => {
  // A run can be left in review after a result was published elsewhere. There is nothing to
  // re-open, so the control stays off and says why.
  const { service } = serviceWith(
    resumableRecords({ publication: legacyPublication() }),
    'needs_review',
    { resumeBlocker: 'already_published: the inquiry already published its result' },
  );

  const view = await service.operatorView(CASE_ID);

  assert.ok(view !== null);
  assert.equal(view.canResume, false);
  assert.match(view.resumeBlockedReason ?? '', /already published its result/);
});

test('the resume reports the transition refusal instead of claiming the run moved', async () => {
  const { service, calls } = serviceWith(resumableRecords(), 'needs_review', {
    resumeBlocker: null,
    // The gate read while holding the case lock found a send the earlier read did not.
    resume: {
      kind: 'refused',
      reason: 'the case still holds a message that may have been sent; reconcile it before resuming',
    },
  });

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.match(result.detail, /may still be in flight\. Reconcile the send, then resume/);
  // The refused transition ran no work: nothing was re-opened, so nothing was published.
  assert.equal(calls.dueWork, 0);
});

test('the resume is refused while the merchant-inquiry flow is switched off', async () => {
  const { service, calls } = serviceWith(resumableRecords(), 'needs_review', {
    resume: { kind: 'released', runId: 'dddddddd-0000-4000-8000-000000000101', state: 'running' },
    enabled: false,
  });

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.equal(result.detail, 'This feature is not enabled on this deployment.');
  assert.deepEqual(calls.releases, []);
});

test('a case with no recorded inquiry has nothing to resume', async () => {
  const { service, calls } = serviceWith(
    { consent: null, run: null, delivery: null, outstanding: [], evidence: [], publication: null },
    'pending',
    {},
  );

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'not_found');
  assert.deepEqual(calls.releases, []);
});

test('a review that a receipt cannot settle is reported without leaking the code', async () => {
  const { service, calls } = serviceWith(resumableRecords(), 'needs_review', {
    resumeBlocker: 'review_not_resumable: the review was not opened for a send outcome',
    // The coordinator holds this run for a reason a settled send cannot answer, so its own
    // gate is what refuses; the operator is told that, not the internal reason code.
    resume: {
      kind: 'refused',
      reason: 'review_not_resumable: the review was not opened for a send outcome, so a settled receipt cannot release it',
    },
  });

  const result = await service.operatorResume({ caseId: CASE_ID, actorId: OPERATOR_ID });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.match(result.detail, /receipt cannot settle/);
  assert.doesNotMatch(result.detail, /review_not_resumable/);
  assert.equal(calls.dueWork, 0, 'a refused resume runs no work');
});

test('a refused send reads as a settled refusal, not an unknown outcome', async () => {
  // The transport recorded a refusal: nothing left, the key is spent and no retry is coming.
  // The console must not ask the operator to reconcile a send the provider already settled.
  const { service } = serviceWith(
    resumableRecords({
      consent: consentWith('active'),
      delivery: deliveryWith({
        state: 'failed',
        acknowledgedAt: '2026-04-02T01:22:00.000Z',
        providerReceiptRef: 'ledger-refusal-resume-test',
        requiresReconciliation: false,
      }),
      audits: [reviewOpened(coordinationReviewCauses.sendRefused)],
    }),
    'needs_review',
    {},
  );

  const view = await service.operatorView(CASE_ID);

  assert.ok(view !== null);
  assert.equal(view.pendingEffect, false);
  assert.equal(view.deliveryState, 'failed');
  assert.match(view.nextStep, /refused the merchant send/);
  assert.doesNotMatch(view.nextStep, /not acknowledged/);
});
