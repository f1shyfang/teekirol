import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HttpException } from '@nestjs/common';

import type { AuthenticatedActor, CoachingProposal, CoachingProposalRevision, QaAssessment } from '@teekirol/shared-types';

import { AnalyticsController } from './analytics.controller.js';
import { AnalyticsOperatorService } from './analytics-operator.service.js';
import { OperatorSessionGuard } from '../../handoffs/http/operator-session.js';
import { operatorPrincipal, type OperatorPrincipal } from '../../handoffs/domain/operator.js';
import { unwrap } from '../../handoffs/http/wire.js';
import type {
  AnalyticsOperatorPort,
  AssessmentReviewCommand,
  ProposalReviewCommand,
  PublicationCommand,
  ReviewOutcome,
  TopicOverrideCommand,
  HoldDispositionCommand,
} from './ports.js';
import type { AnalyticsCapabilities, AnalyticsFixtureGrantMap } from './capabilities.js';
import { capabilitiesFromFixtureGrants, emptyAnalyticsCapabilities } from './capabilities.js';
import type {
  OverviewRecord,
  ProposalRecord,
  ReviewReceiptRecord,
  SubjectAnalyticsRecord,
} from './read-models.js';
import type { DriverRecord, ShadowLedgerEntryRecord } from './read-models.js';
import type { TrendComparison } from '../domain/trends.js';
import type { OverviewView, ProposalView, SubjectView } from './views.js';

/**
 * The server boundary: session principal, explicit grants, case scope, redaction before
 * serialization, and the review commands.
 *
 * Each test drives the real controller and service over a fake port, so what is asserted is
 * the JSON the web routes would receive, not an intermediate shape.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
const READER = '33333333-3333-4333-8333-333333333333';
const REVIEWER = '44444444-4444-4444-8444-444444444444';
const SUBMITTER = '55555555-5555-4555-8555-555555555555';
const CASE_A = '66666666-6666-4666-8666-666666666666';
const CASE_B = '77777777-7777-4777-8777-777777777777';
const CASE_C = '88888888-8888-4888-8888-888888888888';
const PROVISIONAL = '99999999-9999-4999-8999-999999999999';
const ASSESSMENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROPOSAL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FROM = '2026-11-24T00:00:00.000Z';
const TO = '2026-12-08T00:00:00.000Z';

const SENTINEL_TOKEN = 'session-token-that-must-never-be-serialized';

function principal(options: {
  actorId?: string;
  companyId?: string;
  kind?: AuthenticatedActor['kind'];
  caseIds?: readonly string[];
  companyRead?: boolean;
} = {}): OperatorPrincipal {
  const actorId = options.actorId ?? READER;
  const companyId = options.companyId ?? COMPANY;
  const authorities: AuthenticatedActor['authorities'] = [];
  if (options.companyRead === true) {
    authorities.push({ resourceType: 'company', resourceId: companyId, permissions: ['read', 'write'] });
  }
  for (const caseId of options.caseIds ?? []) {
    authorities.push({ resourceType: 'case', resourceId: caseId, permissions: ['read', 'write'] });
  }
  if (authorities.length === 0) {
    authorities.push({ resourceType: 'case', resourceId: CASE_A, permissions: ['read'] });
  }
  const actor: AuthenticatedActor = {
    contractVersion: '1.0',
    actorId,
    companyId,
    kind: options.kind ?? 'operator',
    authenticatedAt: '2026-12-08T01:00:00.000Z',
    identityAssurance: 'operator_sso',
    authorities,
  };
  const scoped = operatorPrincipal(actor, companyId, SENTINEL_TOKEN);
  return scoped;
}

const GRANTS: AnalyticsFixtureGrantMap = {
  companyId: COMPANY,
  grants: [
    { actorId: READER, capabilities: ['aggregate_read'], provisionalMessageIds: [] },
    {
      actorId: REVIEWER,
      capabilities: [
        'aggregate_read',
        'qa_adjudication',
        'taxonomy_adjudication',
        'coaching_review',
        'billing_review',
        'rubric_publication',
        'provisional_evidence',
      ],
      provisionalMessageIds: [PROVISIONAL],
    },
    { actorId: SUBMITTER, capabilities: ['coaching_review'], provisionalMessageIds: [] },
  ],
};

function grantsFor(companyId: string, actorId: string): AnalyticsCapabilities {
  return capabilitiesFromFixtureGrants(GRANTS, companyId, actorId);
}

function trend(): TrendComparison {
  const window = { from: FROM, to: TO };
  const priorWindow = { from: '2026-11-17T00:00:00.000Z', to: FROM };
  const mapping = { taxonomyId: 'taxonomy-booking', version: '1.0.0', digest: `sha256:${'a'.repeat(64)}` };
  const summary = (
    bounds: typeof window,
    counts: { total: number; terminal: number; pending: number },
    assignedByTopic: Record<string, number>,
    caseIdsByTopic: Record<string, readonly string[]>,
  ) => ({
    window: bounds,
    mapping,
    total: counts.total,
    terminal: counts.terminal,
    pending: counts.pending,
    stale: 0,
    missing: 0,
    assignedByTopic,
    caseIdsByTopic,
    unknown: counts.total - counts.terminal,
    ambiguous: 0,
    insufficient: 0,
    offMapping: 0,
    denominator: counts.terminal,
    empty: counts.total === 0,
  });
  const readiness = (bounds: typeof window, ready: boolean) => ({
    window: bounds,
    closed: true,
    inventoryComplete: true,
    settled: ready,
    ready,
    blocking: ready ? [] : (['pending_work'] as const),
  });
  const prior = summary(priorWindow, { total: 10, terminal: 10, pending: 0 }, { 'fee-question': 1 }, { 'fee-question': [CASE_B] });
  const current = summary(window, { total: 10, terminal: 10, pending: 0 }, { 'fee-question': 5 }, {
    'fee-question': [CASE_A, CASE_B, CASE_C],
  });
  return {
    companyId: COMPANY,
    filtersKey: 'all',
    watermark: '2026-12-08T00:00:00.000Z',
    clock: '2026-12-08T03:00:00.000Z',
    mapping,
    thresholds: { minCurrentCount: 5, minCountIncrease: 3, minShareGainPp: 10 },
    comparable: true,
    ready: true,
    readiness: { prior: readiness(priorWindow, true), current: readiness(window, true) },
    prior,
    current,
    rankingAllowed: true,
    drivers: [
      {
        topicId: 'fee-question',
        priorCount: 1,
        currentCount: 5,
        countChange: 4,
        priorSharePp: 10,
        currentSharePp: 50,
        shareGainPp: 40,
        isNew: false,
        flagged: true,
        supportingCaseIds: [CASE_A, CASE_B, CASE_C],
      },
    ],
    flaggedDrivers: [
      {
        topicId: 'fee-question',
        priorCount: 1,
        currentCount: 5,
        countChange: 4,
        priorSharePp: 10,
        currentSharePp: 50,
        shareGainPp: 40,
        isNew: false,
        flagged: true,
        supportingCaseIds: [CASE_A, CASE_B, CASE_C],
      },
    ],
    inputDigest: `sha256:${'b'.repeat(64)}`,
  };
}

function driver(): DriverRecord {
  return {
    topicId: 'fee-question',
    observation: 'Five of ten booking tickets asked about the move fee this week, against one of ten before.',
    investigation: 'Compare the offers sent before each fee question.',
    uncertainty: ['Two tickets were classified from a single turn.'],
    priorCount: 1,
    currentCount: 5,
    countChange: 4,
    priorSharePp: 10,
    currentSharePp: 50,
    shareGainPp: 40,
    isNew: false,
    flagged: true,
    examples: [
      {
        caseId: CASE_A,
        channel: 'web_chat',
        workflow: 'update_booking',
        statement: 'Fee question three hours after a delivered offer.',
        proof: [
          {
            source: 'outreach_delivery',
            sourceId: 'delivery-a',
            sourceVersion: '1',
            caseId: CASE_A,
            structured: { deliveredAt: '2026-12-07T01:00:00.000Z' },
          },
          {
            source: 'case_message',
            sourceId: 'message-a',
            sourceVersion: '1',
            caseId: CASE_A,
            messageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            span: { start: 0, end: 24, unit: 'utf16' },
          },
        ],
      },
      {
        caseId: CASE_B,
        channel: 'email',
        workflow: 'update_booking',
        statement: 'Snippet from a case this reader may not read.',
        proof: [
          {
            source: 'case_message',
            sourceId: 'message-b',
            sourceVersion: '1',
            caseId: CASE_B,
            span: { start: 0, end: 18, unit: 'utf16' },
          },
        ],
      },
      {
        caseId: CASE_C,
        channel: 'sms',
        workflow: 'update_booking',
        statement: 'Another withheld snippet.',
        proof: [
          {
            source: 'case_message',
            sourceId: 'message-c',
            sourceVersion: '1',
            caseId: CASE_C,
            span: { start: 0, end: 18, unit: 'utf16' },
          },
        ],
      },
    ],
    controls: [
      { kind: 'comparable_without_finding', caseId: CASE_A, detail: 'Quoted fee present before the question.' },
      { kind: 'excluded', caseId: CASE_C, detail: 'Offer was never delivered.' },
    ],
  };
}

function ledgerEntry(caseId: string, revision: number): ShadowLedgerEntryRecord {
  return {
    caseId,
    decisionId: `decision-${caseId}-${revision}`,
    revision,
    state: 'pending',
    unitCount: 0,
    gates: ['observation_period'],
    reasons: ['observation_period_running'],
    agreementVersion: '1.0.0',
    ruleVersion: '1.0.0',
    asOf: '2026-12-08T00:00:00.000Z',
    evaluatedAt: '2026-12-08T00:05:00.000Z',
  };
}

function overview(): OverviewRecord {
  return {
    companyId: COMPANY,
    asOf: '2026-12-08T00:00:00.000Z',
    readiness: {
      companyId: COMPANY,
      asOf: '2026-12-08T00:00:00.000Z',
      state: 'ready',
      reasons: [],
      inventoryComplete: true,
      counts: { cases: 10, provisional: 2, pendingWork: 2, unconsumedChanges: 0 },
    },
    interval: { from: FROM, to: TO },
    versions: [
      { kind: 'rubric', id: 'rubric-booking', version: '1.0.0', effectiveFrom: '2026-11-01T00:00:00.000Z' },
      { kind: 'taxonomy', id: 'taxonomy-booking', version: '1.0.0', effectiveFrom: '2026-11-01T00:00:00.000Z' },
    ],
    coverage: {
      interval: { from: FROM, to: TO },
      cases: {
        total: 10,
        scored: 6,
        pending: 2,
        unscored: [
          { reason: 'insufficient_source_evidence', count: 1 },
          { reason: 'exhausted_retries', count: 1 },
        ],
        byChannel: { web_chat: 6, email: 2, voice: 1, sms: 1, whatsapp: 0 },
        handling: { ai_only: 3, human_only: 2, mixed: 3, unknown: 2 },
        touchedChannels: [{ channel: 'web_chat', count: 6 }],
        meanScore: { score: 83.3, sampleSize: 6, rubricVersion: '1.0.0' },
      },
      provisional: { total: 2, scored: 0, pending: 2, unscored: [] },
      combined: { numerator: 6, denominator: 12 },
      backfill: 'complete',
      channels: [{ channel: 'web_chat', wired: true }],
    },
    trend: trend(),
    drivers: [driver()],
    shadow: {
      asOf: '2026-12-08T00:00:00.000Z',
      counts: { excluded: 1, hold: 0, no_unit: 2, pending: 1, eligible: 1, retracted: 0 },
      currentUnits: 1,
      ledger: [ledgerEntry(CASE_A, 2), ledgerEntry(CASE_B, 1)],
      nextCursor: null,
    },
    proposals: [
      {
        proposalId: PROPOSAL,
        state: 'draft',
        patternId: 'fee_disclosure',
        patternVersion: '1.0.0',
        reasonCode: 'quoted_fee_omitted_before_question',
        driverTopicId: 'fee-question',
        window: { from: FROM, to: TO },
        revision: 1,
        updatedAt: '2026-12-08T00:10:00.000Z',
        supportingCaseIds: [CASE_A, CASE_B],
      },
    ],
    nextProposalCursor: null,
  };
}

function assessment(): QaAssessment {
  return {
    companyId: COMPANY,
    assessmentId: ASSESSMENT,
    subject: { kind: 'case', companyId: COMPANY, caseId: CASE_A },
    generation: 3,
    revision: 2,
    kind: 'initial',
    state: 'published',
    definitions: { rubricId: 'rubric-booking', rubricVersion: '1.0.0' },
    evaluator: { build: 'rule-scorer', rulesVersion: '1.0.0', language: 'en' },
    inputDigest: `sha256:${'c'.repeat(64)}`,
    asOf: '2026-12-08T00:00:00.000Z',
    evaluatedAt: '2026-12-08T00:01:00.000Z',
    findings: [
      {
        state: 'scored',
        criterionId: 'outcome_accuracy',
        score: 2,
        reason: 'claim_matches_observed_reference',
        evidence: [
          {
            source: 'operation',
            sourceId: 'operation-a',
            sourceVersion: '4',
            caseId: CASE_A,
            structured: { status: 'confirmed' },
          },
        ],
      },
    ],
    total: { kind: 'scored', score: 83.3, weight: 3 },
    reviewRevision: 0,
    createdAt: '2026-12-08T00:01:00.000Z',
    publishedAt: '2026-12-08T00:01:00.000Z',
  };
}

function proposalRecord(): ProposalRecord {
  const proposal: CoachingProposal = {
    companyId: COMPANY,
    proposalId: PROPOSAL,
    patternId: 'fee_disclosure',
    patternVersion: '1.0.0',
    reasonCode: 'quoted_fee_omitted_before_question',
    window: { from: FROM, to: TO },
    definitions: { rubricId: 'rubric-booking', rubricVersion: '1.0.0', taxonomyId: 'taxonomy-booking', taxonomyVersion: '1.0.0' },
    state: 'draft',
    submitterActorId: SUBMITTER,
    revision: 2,
    createdAt: '2026-12-08T00:10:00.000Z',
    updatedAt: '2026-12-08T00:20:00.000Z',
  };
  const revision: CoachingProposalRevision = {
    companyId: COMPANY,
    proposalId: PROPOSAL,
    revision: 2,
    observedPattern: 'Three offers omitted the quoted fee and were followed by a fee question.',
    baseline: 'One of ten tickets asked about the fee.',
    recommendation: 'Include the quoted move fee before asking for confirmation.',
    trialMetric: 'Share of comparable offers followed by a fee question.',
    limitations: 'Association only; counts describe delivered offers.',
    supportingCases: [CASE_A, CASE_B],
    evidence: [
      {
        source: 'outreach_delivery',
        sourceId: 'delivery-a',
        sourceVersion: '1',
        caseId: CASE_A,
        structured: { deliveredAt: '2026-12-07T01:00:00.000Z' },
      },
    ],
    authorActorId: SUBMITTER,
    createdAt: '2026-12-08T00:20:00.000Z',
  };
  return {
    companyId: COMPANY,
    proposal,
    revision,
    history: [],
    driver: driver(),
    evidenceGeneration: 3,
    versions: [{ kind: 'taxonomy', id: 'taxonomy-booking', version: '1.0.0', effectiveFrom: '2026-11-01T00:00:00.000Z' }],
  };
}

function subjectRecord(): SubjectAnalyticsRecord {
  return {
    companyId: COMPANY,
    subject: { kind: 'case', companyId: COMPANY, caseId: CASE_A },
    asOf: '2026-12-08T00:00:00.000Z',
    stale: false,
    evidenceGeneration: 3,
    handling: 'mixed',
    assessment: assessment(),
    reviews: [],
    assignment: {
      companyId: COMPANY,
      assignmentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      subject: { kind: 'case', companyId: COMPANY, caseId: CASE_A },
      generation: 3,
      revision: 1,
      definitions: { taxonomyId: 'taxonomy-booking', taxonomyVersion: '1.0.0' },
      rulesVersion: '1.0.0',
      inputDigest: `sha256:${'d'.repeat(64)}`,
      state: 'assigned',
      primaryTopicId: 'fee-question',
      candidates: [{ topicId: 'fee-question', phrase: 'change fee', span: { start: 12, end: 23 } }],
      assignedAt: '2026-12-08T00:01:00.000Z',
      createdAt: '2026-12-08T00:01:00.000Z',
    },
    overrides: [],
    holds: [
      {
        companyId: COMPANY,
        holdId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        caseId: CASE_A,
        messageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        canonicalMessageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        deliveryAuthenticated: true,
        state: 'open',
        openedAt: '2026-12-07T05:00:00.000Z',
        dispositionRevision: 0,
        sourceGeneration: 4,
      },
    ],
    dispositions: [],
    entitlement: {
      companyId: COMPANY,
      caseId: CASE_A,
      entitlementKey: `entitlement:${COMPANY}:${CASE_A}`,
      agreementId: 'agreement-booking',
      agreementVersion: '1.0.0',
      state: 'pending',
      unitCount: 0,
      revision: 2,
      observationDeadline: '2026-12-10T05:00:00.000Z',
      updatedAt: '2026-12-07T05:00:00.000Z',
    },
    ledger: [
      {
        companyId: COMPANY,
        decisionId: 'decision-a-2',
        caseId: CASE_A,
        entitlementKey: `entitlement:${COMPANY}:${CASE_A}`,
        agreementId: 'agreement-booking',
        agreementVersion: '1.0.0',
        generation: 4,
        revision: 2,
        ruleVersion: '1.0.0',
        configVersion: '1.0.0',
        inputDigest: `sha256:${'e'.repeat(64)}`,
        state: 'pending',
        unitCount: 0,
        gates: ['observation_period'],
        reasons: ['observation_period_running'],
        observation: {
          verifiedAppliedAt: '2026-12-07T04:00:00.000Z',
          resolvedTransitionAt: '2026-12-07T05:00:00.000Z',
          startsAt: '2026-12-07T05:00:00.000Z',
          deadline: '2026-12-10T05:00:00.000Z',
        },
        observationHours: 72,
        asOf: '2026-12-08T00:00:00.000Z',
        evaluatedAt: '2026-12-08T00:01:00.000Z',
        recordedAt: '2026-12-08T00:01:00.000Z',
      },
    ],
    versions: [{ kind: 'agreement', id: 'agreement-booking', version: '1.0.0', effectiveFrom: '2026-11-01T00:00:00.000Z' }],
    truncated: false,
  };
}

const RECEIPT: ReviewReceiptRecord = {
  kind: 'qa_assessment_review',
  recordId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  revision: 2,
  state: 'affirmed',
  decidedAt: '2026-12-08T02:00:00.000Z',
  actorId: REVIEWER,
  replayed: false,
};

interface PortCalls {
  capabilities: number;
  readiness: number;
  overview: number;
  subject: number;
  proposal: number;
  assessments: AssessmentReviewCommand[];
  overrides: TopicOverrideCommand[];
  proposals: ProposalReviewCommand[];
  holds: HoldDispositionCommand[];
  publications: PublicationCommand[];
}

function fakePort(options: {
  overview?: OverviewRecord;
  subject?: SubjectAnalyticsRecord | null;
  proposal?: ProposalRecord | null;
  outcome?: ReviewOutcome<ReviewReceiptRecord>;
  grants?: (companyId: string, actorId: string) => AnalyticsCapabilities;
}): { port: AnalyticsOperatorPort; calls: PortCalls } {
  const calls: PortCalls = {
    capabilities: 0,
    readiness: 0,
    overview: 0,
    subject: 0,
    proposal: 0,
    assessments: [],
    overrides: [],
    proposals: [],
    holds: [],
    publications: [],
  };
  const committed: ReviewOutcome<ReviewReceiptRecord> = options.outcome ?? { kind: 'committed', record: RECEIPT };
  const record = options.overview ?? overview();
  const grants = options.grants ?? grantsFor;

  const port: AnalyticsOperatorPort = {
    async capabilities({ companyId, actorId }) {
      calls.capabilities += 1;
      return grants(companyId, actorId);
    },
    async readiness() {
      calls.readiness += 1;
      return record.readiness;
    },
    async overview() {
      calls.overview += 1;
      return record;
    },
    async subject({ subject }) {
      calls.subject += 1;
      if (options.subject === null) return null;
      return options.subject ?? { ...subjectRecord(), subject };
    },
    async proposal() {
      calls.proposal += 1;
      return options.proposal === undefined ? proposalRecord() : options.proposal;
    },
    async reviewAssessment(command) {
      calls.assessments.push(command);
      return committed;
    },
    async overrideTopic(command) {
      calls.overrides.push(command);
      return committed;
    },
    async reviewProposal(command) {
      calls.proposals.push(command);
      return committed;
    },
    async disposeHold(command) {
      calls.holds.push(command);
      return committed;
    },
    async publishDefinition(command) {
      calls.publications.push(command);
      return committed;
    },
  };
  return { port, calls };
}

function controllerFor(port: AnalyticsOperatorPort): AnalyticsController {
  return new AnalyticsController(new AnalyticsOperatorService(port));
}

function statusOf(error: unknown): number {
  assert.ok(error instanceof HttpException, 'expected an HttpException');
  return error.getStatus();
}

function codeOf(error: unknown): string {
  assert.ok(error instanceof HttpException, 'expected an HttpException');
  const body = error.getResponse() as { error?: { code?: string } };
  return body.error?.code ?? 'unknown';
}

function expectFailure(error: unknown, status: number, code: string): void {
  assert.equal(statusOf(error), status);
  assert.equal(codeOf(error), code);
}

function reviewBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    assessmentId: ASSESSMENT,
    revision: 2,
    evidenceGeneration: 3,
    requestKey: 'coach-review-1',
    reason: 'Checked the cited turns.',
    disposition: 'affirmed',
    ...overrides,
  };
}

describe('analytics route boundary', () => {
  it('mounts behind the existing operator session guard', () => {
    const guards = Reflect.getMetadata('__guards__', AnalyticsController) as unknown[] | undefined;
    assert.ok(Array.isArray(guards), 'the controller declares guards');
    assert.ok(guards.includes(OperatorSessionGuard), 'the analytics controller uses the operator session guard');
  });

  it('refuses a session that is not a company-scoped operator', async () => {
    const { port, calls } = fakePort({});
    const customer = principal({ kind: 'customer' });
    await assert.rejects(
      () => controllerFor(port).overview(customer, { from: FROM, to: TO }),
      (error: unknown) => {
        expectFailure(error, 403, 'forbidden');
        return true;
      },
    );
    assert.equal(calls.overview, 0, 'no report is read for an actor who is not an operator');

    const otherCompany = principal({ companyId: OTHER_COMPANY });
    const result = await new AnalyticsOperatorService(port).readiness(otherCompany);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'forbidden');
  });

  it('requires the aggregate grant before reading counts', async () => {
    const { port, calls } = fakePort({});
    const noGrants = principal({ actorId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    await assert.rejects(
      () => controllerFor(port).readiness(noGrants),
      (error: unknown) => {
        expectFailure(error, 403, 'forbidden');
        return true;
      },
    );
    assert.equal(calls.readiness, 0, 'a reader without the grant reads no counts');
    assert.equal(calls.overview, 0);

    const reader = principal();
    const readiness = await controllerFor(port).readiness(reader);
    assert.equal(readiness.data.state, 'ready');
  });

  it('keeps permitted cohort counts and only the examples the reader may open', async () => {
    const { port } = fakePort({});
    const reader = principal({ caseIds: [CASE_A] });

    // Only case A is readable: the driver's text spans B and C, so it is withheld whole.
    const serialized = await controllerFor(port).overview(reader, { from: FROM, to: TO });
    const view = serialized.data;
    const [feeDriver] = view.drivers;

    assert.equal(view.coverage.cases.total, 10);
    assert.equal(view.coverage.cases.scored, 6);
    assert.equal(view.coverage.provisional.total, 2);
    assert.deepEqual(view.coverage.combined, { numerator: 6, denominator: 12 });

    assert.equal(feeDriver.topicId, 'fee-question');
    assert.deepEqual(feeDriver.examples.map((example) => example.caseId), [CASE_A]);
    assert.equal(feeDriver.withheldExamples, 2);
    assert.deepEqual(feeDriver.controls.map((control) => control.caseId), [CASE_A]);
    assert.equal(feeDriver.withheldControls, 1);
    assert.equal(feeDriver.observation, '', 'text citing unreadable cases is withheld, not trimmed');
    assert.equal(feeDriver.investigation, '');
    assert.deepEqual(feeDriver.uncertainty, []);

    assert.deepEqual(view.shadow.ledger.map((entry) => entry.caseId), [CASE_A]);
    assert.equal(view.shadow.withheldEntries, 1);
    assert.equal(view.shadow.currentUnits, 1, 'cohort counts stay whole');

    const [proposal] = view.proposals;
    assert.deepEqual(proposal.supportingCaseIds, [CASE_A]);
    assert.equal(proposal.withheldSupportingCases, 1);
    assert.equal(proposal.reviewable, false);

    // The two forbidden cases are named nowhere in the response, and no token is either.
    const json = JSON.stringify(view);
    for (const forbidden of [CASE_B, CASE_C]) assert.equal(json.includes(forbidden), false, forbidden);
    assert.equal(json.includes('Snippet from a case this reader may not read'), false);
    assert.equal(json.includes('Another withheld snippet'), false);
    assert.equal(json.includes(SENTINEL_TOKEN), false);
    assert.equal(json.includes('sessionId'), false);
  });

  it('withholds a whole driver description when every cited case is readable only in part', async () => {
    const { port } = fakePort({});
    const reader = principal({ caseIds: [CASE_A, CASE_B] });
    const view = (await controllerFor(port).overview(reader, { from: FROM, to: TO })).data;
    const [feeDriver] = view.drivers;
    assert.equal(feeDriver.examples.length, 2);
    assert.equal(feeDriver.observation, '', 'one unreadable case still withholds the span of text');
    assert.equal(view.shadow.withheldEntries, 0, 'only the case B entry was unreadable before; it is readable now');
  });

  it('requires a separate, message-scoped grant for a provisional subject', async () => {
    const { port, calls } = fakePort({});
    const server = new AnalyticsOperatorService(port);

    const reader = principal();
    const denied = await server.provisionalDetail(reader, PROVISIONAL);
    assert.equal(denied.ok, false);
    if (denied.ok) return;
    assert.equal(denied.error.code, 'forbidden');
    assert.equal(calls.subject, 0, 'the port is not asked about a message the session may not read');

    const wrongMessage = await server.provisionalDetail(principal({ actorId: REVIEWER }), CASE_A);
    assert.equal(wrongMessage.ok, false);

    const granted = await server.provisionalDetail(principal({ actorId: REVIEWER }), PROVISIONAL);
    assert.equal(granted.ok, true);
    if (!granted.ok) return;
    assert.equal(granted.value.subject.kind, 'provisional');
    assert.deepEqual(granted.value.holds, [], 'a provisional identity carries no case holds');
    assert.equal(granted.value.entitlement, null, 'and no shadow entitlement');
    assert.deepEqual(granted.value.ledger, [], 'and no case ledger');
  });

  it('refuses case detail without read authority and hides a foreign case as missing', async () => {
    const { port } = fakePort({});
    const server = new AnalyticsOperatorService(port);

    // Aggregate grant, no authority over case C.
    const denied = await server.caseDetail(principal(), CASE_C);
    assert.equal(denied.ok, false);
    if (denied.ok) return;
    assert.equal(denied.error.code, 'forbidden');

    const authorized = await server.caseDetail(principal(), CASE_A);
    assert.equal(authorized.ok, true);

    const foreign = await new AnalyticsOperatorService(fakePort({ subject: null }).port).caseDetail(principal(), CASE_A);
    assert.equal(foreign.ok, false);
    if (foreign.ok) return;
    assert.equal(foreign.error.code, 'not_found');
  });

  it('renders the unscored, stale and pending states without inventing a total', async () => {
    const record = subjectRecord();
    const stale: SubjectAnalyticsRecord = {
      ...record,
      stale: true,
      assessment: {
        ...assessment(),
        total: { kind: 'unscored', reason: 'criterion_unassessable' },
        findings: [
          {
            state: 'unknown',
            criterionId: 'outcome_accuracy',
            reason: 'insufficient_source_evidence',
            evidence: [],
          },
        ],
      },
    };
    const service = new AnalyticsOperatorService(fakePort({ subject: stale }).port);
    const result = await service.caseDetail(principal(), CASE_A);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const view: SubjectView = result.value;
    assert.equal(view.stale, true);
    assert.equal(view.assessment?.total.kind, 'unscored');
    assert.equal(view.assessment?.findings[0].state, 'unknown');
    assert.equal(view.assessment?.findings[0].score, undefined);
    assert.equal(view.holds[0].state, 'open');
    assert.equal(view.entitlement?.unitCount, 0);
    assert.equal(view.ledger[0].state, 'pending');
  });

  it('redacts a proposal draft that cites an unreadable case and blocks the review', async () => {
    const { port, calls } = fakePort({});
    const controller = controllerFor(port);

    const view: ProposalView = (await controller.proposal(principal({ actorId: REVIEWER }), PROPOSAL)).data;
    assert.ok(view.text === null, 'the draft is indivisible across its supporting cases');
    assert.deepEqual(view.supportingCaseIds, [CASE_A]);
    assert.equal(view.withheldSupportingCases, 1);
    assert.equal(view.reviewable, false);
    assert.equal(view.history.length, 0);

    // Reviewing it is refused before a decision is recorded.
    const reviewer = principal({ actorId: REVIEWER });
    const attempted = await new AnalyticsOperatorService(port).reviewProposal(reviewer, PROPOSAL, {
      revision: 2,
      evidenceGeneration: 3,
      requestKey: 'coach-review-proposal',
      decision: 'accept',
      reason: 'Looks right.',
    });
    assert.equal(attempted.ok, false);
    if (attempted.ok) return;
    assert.equal(attempted.error.code, 'forbidden');
    assert.equal(calls.proposals.length, 0, 'nothing was committed');
  });

  it('passes the exact revision, generation and request key, and never takes an actor from the body', async () => {
    const { port, calls } = fakePort({});
    const reviewer = principal({ actorId: REVIEWER, caseIds: [CASE_A, CASE_B] });

    const body = reviewBody({ actorId: SUBMITTER, isReviewer: true, companyId: OTHER_COMPANY });
    const receipt = await controllerFor(port).reviewAssessment(reviewer, CASE_A, body);
    assert.equal(receipt.data.recordId, RECEIPT.recordId);

    const [command] = calls.assessments;
    assert.equal(command.revision, 2);
    assert.equal(command.assessmentId, ASSESSMENT);
    assert.equal(command.evidenceGeneration, 3);
    assert.equal(command.requestKey, 'coach-review-1');
    assert.equal(command.actorId, REVIEWER, 'the actor is the session principal, not the body');
    assert.equal(command.companyId, COMPANY, 'the company is the session company, not the body');

    const override = await controllerFor(port).overrideTopic(reviewer, CASE_A, {
      revision: 1,
      evidenceGeneration: 3,
      requestKey: 'coach-override-1',
      state: 'assigned',
      topicId: 'fee-question',
      reason: 'The customer asked about the fee.',
    });
    assert.equal(override.data.revision, 2);
    assert.equal(calls.overrides[0].topicId, 'fee-question');

    const hold = await controllerFor(port).disposeHold(reviewer, CASE_A, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', {
      revision: 1,
      evidenceGeneration: 3,
      requestKey: 'coach-hold-1',
      disposition: 'clear_corroborated',
      reason: 'Merchant confirmed the change; the customer follow-up was a receipt.',
    });
    assert.equal(hold.data.kind, 'qa_assessment_review');
    assert.equal(calls.holds[0].kind, 'clear_corroborated');
  });

  it('refuses a body that omits the revision, generation or request key', async () => {
    const { port, calls } = fakePort({});
    const reviewer = principal({ actorId: REVIEWER });
    const controller = controllerFor(port);

    await assert.rejects(
      () => controller.reviewAssessment(reviewer, CASE_A, { disposition: 'affirmed', reason: 'ok', evidenceGeneration: 3, requestKey: 'coach-review-2' }),
      (error: unknown) => {
        expectFailure(error, 400, 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      () => controller.reviewAssessment(reviewer, CASE_A, { disposition: 'affirmed', reason: 'ok', revision: 2, requestKey: 'coach-review-3' }),
      (error: unknown) => {
        expectFailure(error, 400, 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      () => controller.reviewAssessment(reviewer, CASE_A, { disposition: 'affirmed', reason: 'ok', revision: 2, evidenceGeneration: 3 }),
      (error: unknown) => {
        expectFailure(error, 400, 'invalid_request');
        return true;
      },
    );
    assert.equal(calls.assessments.length, 0);

    await assert.rejects(
      () => controller.overrideTopic(reviewer, CASE_A, {
        revision: 1,
        evidenceGeneration: 3,
        requestKey: 'coach-override-2',
        state: 'assigned',
        reason: 'missing topic',
      }),
      (error: unknown) => {
        expectFailure(error, 400, 'invalid_request');
        return true;
      },
    );
  });

  it('leaves a stale, conflicting or self-reviewing decision uncommitted', async () => {
    const stale = fakePort({ outcome: { kind: 'stale', currentRevision: 3, detail: 'Another reviewer decided.' } });
    const reviewer = principal({ actorId: REVIEWER });
    await assert.rejects(
      () => controllerFor(stale.port).reviewAssessment(reviewer, CASE_A, reviewBody()),
      (error: unknown) => {
        expectFailure(error, 409, 'stale_claim');
        return true;
      },
    );

    const conflicting = fakePort({ outcome: { kind: 'conflict', detail: 'The key was used for a rejection.' } });
    await assert.rejects(
      () => controllerFor(conflicting.port).reviewAssessment(reviewer, CASE_A, reviewBody()),
      (error: unknown) => {
        expectFailure(error, 409, 'conflict');
        return true;
      },
    );

    const independent = fakePort({ outcome: { kind: 'not_independent', detail: 'You submitted this draft.' } });
    const selfReview = await new AnalyticsOperatorService(independent.port).reviewAssessment(reviewer, CASE_A, {
      assessmentId: ASSESSMENT,
      revision: 2,
      evidenceGeneration: 3,
      requestKey: 'coach-review-4',
      disposition: 'affirmed',
      reason: 'Mine.',
    });
    assert.equal(selfReview.ok, false);
    if (selfReview.ok) return;
    assert.equal(selfReview.error.code, 'forbidden');
  });

  it('refuses a proposal review from its own submitter and a stale revision', async () => {
    const { port, calls } = fakePort({});
    const server = new AnalyticsOperatorService(port);

    const selfReview = await server.reviewProposal(principal({ actorId: SUBMITTER, caseIds: [CASE_A, CASE_B] }), PROPOSAL, {
      revision: 2,
      evidenceGeneration: 3,
      requestKey: 'coach-review-5',
      decision: 'accept',
      reason: 'Accepting mine.',
    });
    assert.equal(selfReview.ok, false);
    if (selfReview.ok) return;
    assert.equal(selfReview.error.code, 'forbidden');
    assert.equal(calls.proposals.length, 0);

    const stale = await server.reviewProposal(principal({ actorId: REVIEWER, caseIds: [CASE_A, CASE_B] }), PROPOSAL, {
      revision: 1,
      evidenceGeneration: 3,
      requestKey: 'coach-review-6',
      decision: 'accept',
      reason: 'Accepting the old one.',
    });
    assert.equal(stale.ok, false);
    if (stale.ok) return;
    assert.equal(stale.error.code, 'stale_claim');
    assert.equal(calls.proposals.length, 0, 'a stale revision never reaches the store');
  });

  it('separates rubric from taxonomy publication', async () => {
    const { port, calls } = fakePort({});
    const controller = controllerFor(port);
    const reviewer = principal({ actorId: REVIEWER });

    const publication = {
      version: '1.1.0',
      effectiveFrom: '2026-12-09T00:00:00.000Z',
      digest: `sha256:${'f'.repeat(64)}`,
      requestKey: 'coach-publish-1',
      reason: 'Adds the pending-claim anchor.',
    };
    await controller.publishRubric(reviewer, publication);
    assert.equal(calls.publications[0].kind, 'rubric');

    // The same actor holds no taxonomy publication grant.
    await assert.rejects(
      () => controller.publishTaxonomy(reviewer, publication),
      (error: unknown) => {
        expectFailure(error, 403, 'forbidden');
        return true;
      },
    );
    assert.equal(calls.publications.length, 1);
  });

  it('rejects an overview request without an explicit interval', async () => {
    const { port, calls } = fakePort({});
    const controller = controllerFor(port);
    await assert.rejects(
      () => controller.overview(principal(), {}),
      (error: unknown) => {
        expectFailure(error, 400, 'invalid_request');
        return true;
      },
    );
    assert.equal(calls.overview, 0);
  });

  it('reports an unavailable store instead of an empty report', async () => {
    const port = fakePort({}).port;
    const failing: AnalyticsOperatorPort = {
      ...port,
      async overview() {
        throw new Error('connection reset');
      },
    };
    await assert.rejects(
      () => controllerFor(failing).overview(principal(), { from: FROM, to: TO }),
      (error: unknown) => {
        expectFailure(error, 503, 'upstream_unavailable');
        return true;
      },
    );
  });

  it('maps an unreachable grant lookup to a failure, not to no access', async () => {
    const port = fakePort({}).port;
    const failing: AnalyticsOperatorPort = {
      ...port,
      async capabilities() {
        throw new Error('SYNTHETIC_PRIVATE_GRANT_DIAGNOSTIC');
      },
    };
    const result = await new AnalyticsOperatorService(failing).readiness(principal());
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'upstream_unavailable');
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE_GRANT_DIAGNOSTIC/u);
    assert.equal(grantsFor(COMPANY, READER).capabilities.length > 0, true);
    assert.equal(emptyAnalyticsCapabilities(COMPANY, READER).capabilities.length, 0);
  });

  it('unwraps a view into the documented envelope', async () => {
    const { port } = fakePort({});
    const view: OverviewView = (await controllerFor(port).overview(principal(), { from: FROM, to: TO })).data;
    const envelope = unwrap({ ok: true, value: view });
    assert.equal(envelope.data.trend.prior.label, 'prior');
    assert.equal(envelope.data.trend.current.label, 'current');
    assert.equal(envelope.data.trend.prior.total, 10);
    assert.equal(envelope.data.trend.current.total, 10);
    assert.equal(envelope.data.drivers[0].flagged, true);
    assert.equal(envelope.data.shadow.counts.eligible, 1);
  });
});
