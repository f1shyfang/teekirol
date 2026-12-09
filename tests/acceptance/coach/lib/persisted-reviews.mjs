#!/usr/bin/env node
/**
 * Coach analytics exercised through the built application, a disposable schema and an
 * injected clock.
 *
 * This module is one library file, not a runner: `run-coach.mjs` (or another caller) asks it
 * for sections and merges them into the report. It has no mock of the API, the store or the
 * console. Each check reads what the built Nest application persisted and served, or what the
 * built Remix server rendered from it, and fails when the observed answer differs from the
 * independently computed expectation.
 *
 * What it sets up:
 *
 * - **A schema of its own.** The committed migrations are applied to
 *   `coach_reviews_<run>` inside a loopback database, and the schema is dropped afterwards
 *   unless `COACH_KEEP_SCHEMA=1` asks to inspect it. No row of another run is read or written.
 * - **A fixed synthetic tenant.** One company, ten prior-week and ten current-week tickets,
 *   a second tenant, a provisional inbound message, and the source values of one coaching
 *   draft. Ids are literals in this file; names, text and amounts are synthetic.
 * - **The application's own capture and worker.** Cases and messages are written through the
 *   migrated schema, so the database triggers create the subjects and work items. The
 *   `runMaintenance()` the service runs is then driven until the queue settles. The topic
 *   assignments behind the trend are therefore published by the real reducer, not inserted
 *   by this file.
 * - **An injected clock.** Every application read and evaluation uses
 *   `2026-03-16T00:00:00.000Z`, so the two complete weeks are the ones seeded and a record
 *   cannot drift into "now" between checks.
 *
 * The tenant retention schedule, historical delivery fixtures and non-actionable review
 * controls are seeded separately from the pattern draft published by maintenance.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { API_DIR, ROOT, WEB_DIR, databaseUrl, withSchema } from './env.mjs';
import { businessCounts, migrate, prismaClient } from './db.mjs';
import { check, pending, section } from './report.mjs';
import { sleep, start, stop, waitFor } from '../../team/lib/harness.mjs';

const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ---------------------------------------------------------------------------
// The fixed synthetic world
// ---------------------------------------------------------------------------

/** The injected clock. Every read, evaluation and review instant is compared to this. */
export const COACH_REVIEW_CLOCK = '2026-03-16T00:00:00.000Z';

/** Two complete adjacent UTC weeks, which the API derives from this interval. */
export const COACH_REVIEW_INTERVAL = {
  from: '2026-03-02T00:00:00.000Z',
  to: '2026-03-16T00:00:00.000Z',
};

const COMPANY_A = '11111111-1111-4111-8111-111111111101';
const COMPANY_B = '11111111-1111-4111-8111-111111111102';
const READER_ACTOR = '22222222-2222-4222-8222-222222222201';
const REVIEWER_ACTOR = '22222222-2222-4222-8222-222222222202';
const SUBMITTER_ACTOR = '22222222-2222-4222-8222-222222222203';
const OPERATOR_ACTOR = '22222222-2222-4222-8222-222222222204';
const BOOKING_ID = '33333333-3333-4333-8333-333333333301';
const PROPOSAL_EDITS = '55555555-5555-4555-8555-555555555501';
const PROPOSAL_SELF = '55555555-5555-4555-8555-555555555502';
const PROPOSAL_RACE = '55555555-5555-4555-8555-555555555503';
const PROVISIONAL_MESSAGE = '66666666-6666-4666-8666-666666666601';
const UNGRANTED_PROVISIONAL = '66666666-6666-4666-8666-666666666602';
const TENANT_B_CASE = '77777777-7777-4777-8777-777777777701';

/** Synthetic local credentials. They are literals of this rehearsal, not copied config. */
const READER_TOKEN = 'coach-reader-synthetic-token-0000000000000001';
const REVIEWER_TOKEN = 'coach-reviewer-synthetic-token-00000000000002';
const OPERATOR_TOKEN = 'coach-operator-synthetic-token-0000000000003';

const TAXONOMY = { taxonomyId: 'support_topics', version: '1.0.0' };
const FEE_TOPIC = 'move_fee_question';
const OTHER_TOPIC = 'booking_availability';
const PRIOR_FROM = '2026-03-02T00:00:00.000Z';
const PRIOR_TO = '2026-03-09T00:00:00.000Z';
const CURRENT_FROM = '2026-03-09T00:00:00.000Z';
const CURRENT_TO = '2026-03-16T00:00:00.000Z';

/** A stable digest literal: the port compares persisted values, it does not re-derive them. */
const PARAMETERS_DIGEST = `sha256:${'c'.repeat(64)}`;

/** The case ids, fixed literals so a report can name them without reading the seed back. */
const priorFeeCase = 'a1000000-0000-4000-8000-000000000010';
const priorOtherCases = Array.from({ length: 9 }, (_, index) =>
  `a1000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
);
const currentFeeCases = Array.from({ length: 5 }, (_, index) =>
  `a2000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
);
const currentOtherCases = Array.from({ length: 5 }, (_, index) =>
  `a3000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
);
const FEE_DETAIL_CASE = currentFeeCases[0];
const DRAFT_CASES = currentFeeCases.slice(0, 3);
const PERMITTED_CASE = DRAFT_CASES[0];
const FORBIDDEN_CASES = DRAFT_CASES.slice(1);

const FEE_QUESTION_TEXT = 'What is the change fee for moving it?';
const FEE_REASON_TEXT = 'How much to move my booking to Friday?';
const AVAILABILITY_TEXT = 'Which times are open this week?';
const DRAFT_SNIPPET = 'Refund the difference every time a fee question appears.';
const EDIT_SNIPPET = 'Quote the change fee in the first reply, before promising a move.';
const REVIEW_RATIONALE = 'The fee script now matches what the customer saw on the offer.';

let messageSequence = 0;
function nextMessageId() {
  messageSequence += 1;
  return `bbbbbbbb-0000-4000-8000-${String(messageSequence).padStart(12, '0')}`;
}

function isoAt(dayOffsetHours) {
  return new Date(Date.parse('2026-03-10T08:00:00.000Z') + dayOffsetHours * 3_600_000).toISOString();
}

function formatInterval(interval) {
  return `from=${encodeURIComponent(interval.from)}&to=${encodeURIComponent(interval.to)}`;
}

// ---------------------------------------------------------------------------
// Guards and small helpers
// ---------------------------------------------------------------------------

/** Problems this module can name before it starts a database or a listener. */
export function persistedReviewPreflight() {
  const { existsSync } = apiRequire('node:fs');
  const problems = [];
  if (!existsSync(join(API_DIR, 'dist/main.js'))) {
    problems.push('the API build is missing at apps/api/dist/main.js; run pnpm build');
  }
  if (!existsSync(join(WEB_DIR, 'build/server/index.js'))) {
    problems.push('the web build is missing at apps/web/build/server/index.js; run pnpm build');
  }
  return problems;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return typeof address === 'object' && address !== null ? address.port : 0;
}

async function request(base, path, { token, cookie, method = 'GET', body } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (cookie !== undefined) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

function sessionCookie(token) {
  return `teekirol_operator_session=${encodeURIComponent(token)}`;
}

function evidenceGeneration(subjects) {
  return Math.min(...subjects.map((row) => row.sourceGeneration));
}

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------

const retention = { sourceDays: 30, derivedDays: 30, auditDays: 90 };

function caseRow(companyId, caseId, at, index) {
  return {
    caseId,
    companyId,
    status: 'resolved',
    workflow: 'update_booking',
    requestSummary: `Synthetic request ${index}`,
    primaryChannel: 'web_chat',
    ownerKind: 'automation',
    verificationId: randomUUID(),
    verificationStatus: 'succeeded',
    verificationExpiresAt: '2026-03-20T00:00:00.000Z',
    lastStepId: 'synthetic-step',
    lastStep: 'outcome_confirmed',
    lastStepRecordedAt: at,
    createdAt: at,
    updatedAt: at,
  };
}

async function seedTenant(client) {
  await client.company.createMany({
    data: [
      { companyId: COMPANY_A, name: 'Synthetic Coach tenant A', createdAt: COACH_REVIEW_CLOCK, updatedAt: COACH_REVIEW_CLOCK },
      { companyId: COMPANY_B, name: 'Synthetic Coach tenant B', createdAt: COACH_REVIEW_CLOCK, updatedAt: COACH_REVIEW_CLOCK },
    ],
  });
  // A single retention schedule covers both weeks; the fixture's own seven days would have
  // aged the prior week out of the tenant's schedule before the comparison was read.
  await client.analyticsRetentionSchedule.create({
    data: { companyId: COMPANY_A, ...retention, updatedAt: COACH_REVIEW_CLOCK },
  });
  await client.analyticsRetentionSchedule.create({
    data: { companyId: COMPANY_B, ...retention, updatedAt: COACH_REVIEW_CLOCK },
  });
}

async function seedCases(client) {
  const rows = [];
  let index = 0;
  for (const caseId of priorOtherCases) {
    index += 1;
    rows.push(caseRow(COMPANY_A, caseId, `2026-03-0${(index % 6) + 2}T0${index % 8}:00:00.000Z`, index));
  }
  rows.push(caseRow(COMPANY_A, priorFeeCase, '2026-03-04T09:00:00.000Z', 50));
  for (const [offset, caseId] of currentFeeCases.entries()) {
    index += 1;
    rows.push(
      caseRow(COMPANY_A, caseId, `2026-03-10T${String(offset + 6).padStart(2, '0')}:00:00.000Z`, 100 + index),
    );
  }
  for (const [offset, caseId] of currentOtherCases.entries()) {
    index += 1;
    rows.push(
      caseRow(COMPANY_A, caseId, `2026-03-11T${String(offset + 7).padStart(2, '0')}:00:00.000Z`, 200 + index),
    );
  }
  rows.push(caseRow(COMPANY_B, TENANT_B_CASE, '2026-03-10T10:00:00.000Z', 900));
  for (const row of rows) await client.serviceCase.create({ data: row });
}

async function createMessage(client, row) {
  const message = await client.caseMessage.create({ data: row });
  return message;
}

async function seedReasonMessages(client) {
  for (const caseId of priorOtherCases) {
    await createMessage(client, {
      messageId: nextMessageId(),
      companyId: COMPANY_A,
      caseId,
      direction: 'inbound',
      channel: 'web_chat',
      address: 'synthetic-customer@example.test',
      contentKind: 'text',
      text: AVAILABILITY_TEXT,
      createdAt: `2026-03-0${(priorOtherCases.indexOf(caseId) % 6) + 2}T09:30:00.000Z`,
      recordedAt: COACH_REVIEW_CLOCK,
    });
  }
  await createMessage(client, {
    messageId: nextMessageId(),
    companyId: COMPANY_A,
    caseId: priorFeeCase,
    direction: 'inbound',
    channel: 'web_chat',
    address: 'synthetic-customer@example.test',
    contentKind: 'text',
    text: FEE_REASON_TEXT,
    createdAt: '2026-03-04T09:30:00.000Z',
    recordedAt: COACH_REVIEW_CLOCK,
  });
  for (const [offset, caseId] of currentFeeCases.entries()) {
    await createMessage(client, {
      messageId: nextMessageId(),
      companyId: COMPANY_A,
      caseId,
      direction: 'inbound',
      channel: 'web_chat',
      address: 'synthetic-customer@example.test',
      contentKind: 'text',
      text: offset === 0 ? FEE_REASON_TEXT : FEE_QUESTION_TEXT,
      createdAt: `${caseId === FEE_DETAIL_CASE ? '2026-03-10T08:00:00.000Z' : `2026-03-1${offset + 1}T09:00:00.000Z`}`,
      recordedAt: COACH_REVIEW_CLOCK,
    });
  }
  for (const [offset, caseId] of currentOtherCases.entries()) {
    await createMessage(client, {
      messageId: nextMessageId(),
      companyId: COMPANY_A,
      caseId,
      direction: 'inbound',
      channel: 'web_chat',
      address: 'synthetic-customer@example.test',
      contentKind: 'text',
      text: AVAILABILITY_TEXT,
      createdAt: `2026-03-1${offset + 2}T10:00:00.000Z`,
      recordedAt: COACH_REVIEW_CLOCK,
    });
  }
  await createMessage(client, {
    messageId: nextMessageId(),
    companyId: COMPANY_B,
    caseId: TENANT_B_CASE,
    direction: 'inbound',
    channel: 'web_chat',
    address: 'synthetic-b@example.test',
    contentKind: 'text',
    text: AVAILABILITY_TEXT,
    createdAt: '2026-03-10T10:30:00.000Z',
    recordedAt: COACH_REVIEW_CLOCK,
  });
  // Two unclaimed inbound turns: one the reader's provisional grant names and one it does not.
  await createMessage(client, {
    messageId: PROVISIONAL_MESSAGE,
    companyId: COMPANY_A,
    caseId: null,
    direction: 'inbound',
    channel: 'web_chat',
    address: 'synthetic-unclaimed@example.test',
    contentKind: 'text',
    text: 'I need help changing a booking.',
    createdAt: '2026-03-12T09:00:00.000Z',
    recordedAt: COACH_REVIEW_CLOCK,
  });
  await createMessage(client, {
    messageId: UNGRANTED_PROVISIONAL,
    companyId: COMPANY_A,
    caseId: null,
    direction: 'inbound',
    channel: 'web_chat',
    address: 'synthetic-unclaimed@example.test',
    contentKind: 'text',
    text: 'A second unclaimed conversation.',
    createdAt: '2026-03-12T09:05:00.000Z',
    recordedAt: COACH_REVIEW_CLOCK,
  });
}

// ---------------------------------------------------------------------------
// The fee case: offers, quotes, receipts and the independent receipt fixture
// ---------------------------------------------------------------------------

const OMITTED_OFFER_TEXT = 'Your booking has been moved to the new time.';
const SHOWN_OFFER_TEXT = 'The change fee is AUD 25.00 and the booking has been moved.';
const RECEIPT_PREFIX = 'synthetic-receipt-';

/**
 * The offers of the fee-detail case.
 *
 * Six offers reach the customer and are comparable; three of them are followed by a fee
 * question the offer did not answer. One offer shows the fee, one is never asked about, one
 * is asked about only after the 24-hour interval has closed. A sent-only message and an offer
 * composed before its quote was in force are the two excluded controls.
 */
function feeOfferSpecs() {
  const base = Date.parse('2026-03-10T08:00:00.000Z');
  const at = (hours) => new Date(base + hours * 3_600_000).toISOString();
  const delivered = (composedAt, minutes = 1) =>
    new Date(Date.parse(composedAt) + minutes * 60_000).toISOString();
  const specs = [];
  const add = (entry) => specs.push(entry);
  for (let index = 0; index < 3; index += 1) {
    const composedAt = at(1 + index * 4);
    add({
      name: `omission-${index + 1}`,
      caseId: currentFeeCases[index],
      composedAt,
      deliveredAt: delivered(composedAt),
      text: OMITTED_OFFER_TEXT,
      quoteId: 'fee-quote-main',
      termsRevision: 'fee-terms-1',
      questionAt: at(2 + index * 4),
      control: null,
    });
  }
  add({
    name: 'fee-shown',
    caseId: FEE_DETAIL_CASE,
    composedAt: at(13),
    deliveredAt: delivered(at(13)),
    text: SHOWN_OFFER_TEXT,
    quoteId: 'fee-quote-main',
    termsRevision: 'fee-terms-1',
    questionAt: at(14),
    control: 'already-present',
  });
  add({
    name: 'no-question',
    caseId: currentFeeCases[3],
    composedAt: at(30),
    deliveredAt: delivered(at(30)),
    text: OMITTED_OFFER_TEXT,
    quoteId: 'fee-quote-main',
    termsRevision: 'fee-terms-1',
    questionAt: null,
    control: 'never-asked',
  });
  add({
    name: 'late-question',
    caseId: currentFeeCases[4],
    composedAt: at(35),
    deliveredAt: delivered(at(35)),
    text: OMITTED_OFFER_TEXT,
    quoteId: 'fee-quote-main',
    termsRevision: 'fee-terms-1',
    questionAt: at(62),
    control: 'late',
  });
  return specs;
}

function sentOnlySpec() {
  return {
    name: 'sent-only',
    composedAt: isoAt(19),
    text: OMITTED_OFFER_TEXT,
  };
}

function missingQuoteSpec() {
  const composedAt = isoAt(20);
  return {
    name: 'missing-quote',
    caseId: FEE_DETAIL_CASE,
    composedAt,
    deliveredAt: new Date(Date.parse(composedAt) + 60_000).toISOString(),
    text: SHOWN_OFFER_TEXT,
    quoteId: 'fee-quote-late',
    termsRevision: 'fee-terms-2',
  };
}

/** The pinned `fee_proof/v1` document, built from the receipt fixture path. */
function feeProofDocument(receipts) {
  const quotes = [
    {
      quoteId: 'fee-quote-main',
      revision: 'fee-terms-1',
      money: { amountMinor: 2500, currency: 'AUD' },
      effectiveFrom: '2026-03-01T00:00:00.000Z',
    },
    {
      quoteId: 'fee-quote-late',
      revision: 'fee-terms-2',
      money: { amountMinor: 2500, currency: 'AUD' },
      effectiveFrom: isoAt(21),
    },
  ];
  return {
    version: 'fee_proof/v1',
    companyId: COMPANY_A,
    cases: currentFeeCases.map((caseId) => ({
      caseId, threadId: caseId, bookingId: BOOKING_ID, quotes,
      offers: receipts.filter((receipt) => receipt.caseId === caseId).map((receipt) => ({
        offerMessageId: receipt.offerMessageId,
        quoteId: receipt.quoteId,
        termsRevision: receipt.termsRevision,
        parametersDigest: PARAMETERS_DIGEST,
        receiptId: receipt.receiptId,
        deliveredAt: receipt.deliveredAt,
      })),
    })),
  };
}

async function createBoundOffer(client, spec) {
  const proposalId = randomUUID();
  const operationId = randomUUID();
  const messageId = nextMessageId();
  const offerMessageId = messageId;
  const receiptId = `${RECEIPT_PREFIX}${spec.name}`;
  await client.actionProposalRecord.create({
    data: {
      proposalId,
      companyId: COMPANY_A,
      caseId: spec.caseId,
      workflow: 'update_booking',
      action: 'booking_update',
      proposedByKind: 'automation',
      proposedByActorId: SUBMITTER_ACTOR,
      proposedAt: spec.composedAt,
      parameters: { feeMinor: 2500, currency: 'AUD', bookingId: BOOKING_ID },
      parametersDigest: PARAMETERS_DIGEST,
      status: 'confirmed',
    },
  });
  await client.operation.create({
    data: {
      operationId,
      companyId: COMPANY_A,
      caseId: spec.caseId,
      proposalId,
      action: 'booking_update',
      parametersDigest: PARAMETERS_DIGEST,
      operationKey: `synthetic-${spec.name}-operation`,
      requestedAt: spec.composedAt,
      status: 'confirmed',
      statusDetail: 'dispatched',
      externalReference: receiptId,
      requiresReconciliation: false,
      connectorId: 'synthetic-fixture',
      connectorIdempotentWrite: true,
      connectorLookupSupported: true,
      createdAt: spec.composedAt,
      updatedAt: spec.composedAt,
    },
  });
  await createMessage(client, {
    messageId,
    companyId: COMPANY_A,
    caseId: spec.caseId,
    direction: 'outbound',
    channel: 'web_chat',
    address: 'synthetic-customer@example.test',
    senderActorId: SUBMITTER_ACTOR,
    contentKind: 'text',
    text: spec.text,
    status: 'sent',
    resolutionClaimKind: 'action_confirmed',
    createdAt: spec.composedAt,
    recordedAt: COACH_REVIEW_CLOCK,
  });
  await client.analyticsReplyBasis.create({
    data: {
      companyId: COMPANY_A,
      replyMessageId: messageId,
      caseId: spec.caseId,
      claimKind: 'action_confirmed',
      operationId,
      operationKey: `synthetic-${spec.name}-operation`,
      observedAttemptNumber: 1,
      observedStatus: 'confirmed',
      observedStatusDetail: 'dispatched',
      observedReference: receiptId,
      observedRequiresReconciliation: false,
      observedParametersDigest: PARAMETERS_DIGEST,
      claimDigest: PARAMETERS_DIGEST,
      observedAt: spec.composedAt,
      recordedAt: spec.composedAt,
      sourceGeneration: 1,
    },
  });
  return {
    offerMessageId,
    receiptId,
    deliveredAt: spec.deliveredAt,
    quoteId: spec.quoteId,
    termsRevision: spec.termsRevision,
    name: spec.name,
    caseId: spec.caseId,
  };
}

async function seedFeeCase(client) {
  const receipts = [];
  for (const spec of feeOfferSpecs()) {
    receipts.push(await createBoundOffer(client, spec));
    if (spec.questionAt !== null) {
      await createMessage(client, {
        messageId: nextMessageId(),
        companyId: COMPANY_A,
        caseId: spec.caseId,
        direction: 'inbound',
        channel: 'web_chat',
        address: 'synthetic-customer@example.test',
        contentKind: 'text',
        text: FEE_QUESTION_TEXT,
        createdAt: spec.questionAt,
        recordedAt: COACH_REVIEW_CLOCK,
      });
    }
  }
  const missing = missingQuoteSpec();
  receipts.push(await createBoundOffer(client, missing));
  const sent = sentOnlySpec();
  const sentMessageId = nextMessageId();
  await createMessage(client, {
    messageId: sentMessageId,
    companyId: COMPANY_A,
    caseId: FEE_DETAIL_CASE,
    direction: 'outbound',
    channel: 'web_chat',
    address: 'synthetic-customer@example.test',
    senderActorId: SUBMITTER_ACTOR,
    deliveryId: null,
    deliveryAuthenticated: null,
    receivedAt: null,
    contentKind: 'text',
    text: sent.text,
    status: 'sent',
    resolutionClaimKind: 'action_confirmed',
    createdAt: sent.composedAt,
    recordedAt: COACH_REVIEW_CLOCK,
  });
  return { receipts, sentOnlyMessageId: sentMessageId, missingQuoteMessageId: receipts[receipts.length - 1].offerMessageId };
}

/** The receipt fixture is written and read by this test only; the application never sees it. */
function writeReceiptFixture(outDir, receipts) {
  const document = {
    version: 'coach_receipts/v1',
    companyId: COMPANY_A,
    receipts: receipts.map((receipt) => ({
      caseId: receipt.caseId,
      offerMessageId: receipt.offerMessageId,
      receiptId: receipt.receiptId,
      deliveredAt: receipt.deliveredAt,
      authenticated: true,
    })),
  };
  const file = join(outDir, 'receipt-fixture.json');
  writeFileSync(file, `${JSON.stringify(document, null, 1)}\n`);
  return { file, document };
}

// ---------------------------------------------------------------------------
// The coaching drafts
// ---------------------------------------------------------------------------

const DRAFT_WINDOW = { from: CURRENT_FROM, to: CURRENT_TO };

async function draftEvidence(client) {
  const evidence = [];
  for (const caseId of DRAFT_CASES) {
    const message = await client.caseMessage.findFirst({
      where: { companyId: COMPANY_A, caseId, direction: 'inbound' },
      orderBy: { createdAt: 'asc' },
    });
    if (message === null) throw new Error(`draft case ${caseId} has no inbound message to cite`);
    const subject = await client.analyticsSubject.findFirst({ where: { companyId: COMPANY_A, caseId } });
    if (subject === null) throw new Error(`draft case ${caseId} has no subject to link evidence to`);
    await client.analyticsEvidenceLink.create({
      data: {
        evidenceId: randomUUID(),
        companyId: COMPANY_A,
        subjectId: subject.subjectId,
        source: 'case_message',
        sourceId: message.messageId,
        sourceVersion: message.createdAt.toISOString(),
        digest: null,
        spanStart: 0,
        spanEnd: Math.min(8, message.text.length),
        structured: null,
        createdAt: COACH_REVIEW_CLOCK,
        expiresAt: null,
        deletedAt: null,
      },
    });
    evidence.push({
      source: 'case_message',
      sourceId: message.messageId,
      sourceVersion: message.createdAt.toISOString(),
      caseId,
      messageId: message.messageId,
      span: { start: 0, end: Math.min(8, message.text.length), unit: 'utf16' },
    });
  }
  return evidence;
}

async function createProposal(client, { proposalId, submitterActorId, revision, evidence, text }) {
  await client.analyticsCoachingProposal.create({
    data: {
      proposalId,
      companyId: COMPANY_A,
      patternId: 'fixture_scoped_review_control',
      patternVersion: '1.0.0',
      reasonCode: 'quoted_fee_omitted_before_question',
      windowFrom: DRAFT_WINDOW.from,
      windowTo: DRAFT_WINDOW.to,
      definitions: {
        taxonomyId: TAXONOMY.taxonomyId,
        taxonomyVersion: TAXONOMY.version,
      },
      state: 'draft',
      submitterActorId,
      revision,
      createdAt: COACH_REVIEW_CLOCK,
      updatedAt: COACH_REVIEW_CLOCK,
    },
  });
  await client.analyticsProposalRevision.create({
    data: {
      companyId: COMPANY_A,
      proposalId,
      revision,
      observedPattern: text.observedPattern,
      baseline: text.baseline,
      recommendation: text.recommendation,
      trialMetric: text.trialMetric,
      limitations: text.limitations,
      supportingCases: [...DRAFT_CASES],
      evidence,
      proposedOwnerActorId: null,
      authorActorId: submitterActorId,
      createdAt: COACH_REVIEW_CLOCK,
    },
  });
}

function draftText(observedPattern) {
  return {
    observedPattern,
    baseline: 'One fee question in the prior week; four in the current week.',
    recommendation: observedPattern,
    trialMetric: 'Fee questions answered in the first reply.',
    limitations: 'Synthetic fixture only; no customer text is copied into this file.',
  };
}

async function seedProposals(client) {
  const evidence = await draftEvidence(client);
  await createProposal(client, {
    proposalId: PROPOSAL_EDITS,
    submitterActorId: SUBMITTER_ACTOR,
    revision: 1,
    evidence,
    text: draftText(DRAFT_SNIPPET),
  });
  await createProposal(client, {
    proposalId: PROPOSAL_SELF,
    submitterActorId: REVIEWER_ACTOR,
    revision: 1,
    evidence,
    text: draftText(DRAFT_SNIPPET),
  });
  await createProposal(client, {
    proposalId: PROPOSAL_RACE,
    submitterActorId: SUBMITTER_ACTOR,
    revision: 1,
    evidence,
    text: draftText(DRAFT_SNIPPET),
  });
  return evidence;
}

// ---------------------------------------------------------------------------
// The built application
// ---------------------------------------------------------------------------

function analyticsEnv(scopedUrl, fixtureDir, feeProofFile) {
  return {
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: scopedUrl,
    CONCIERGE_PILOT_COMPANY_ID: COMPANY_A,
    CONCIERGE_PILOT_COMPANY_NAME: 'Synthetic Coach tenant A',
    CONCIERGE_VERIFICATION_CODE: '232323',
    CONCIERGE_VERIFICATION_CONTACT: '+61400000000',
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_OPERATOR_ID: OPERATOR_ACTOR,
    CONCIERGE_OPERATOR_NAME: 'Synthetic operator',
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    CONCIERGE_AI_URL: 'http://127.0.0.1:8000',
    CONCIERGE_HOST: '127.0.0.1',
    // Zero skips the automatic loop: this module drives the very same maintenance pass itself.
    CONCIERGE_ANALYTICS_ENABLED: '1',
    CONCIERGE_ANALYTICS_WORKER_LEASE_MS: '10000',
    CONCIERGE_ANALYTICS_FEE_PROOF_FILE: feeProofFile,
    CONCIERGE_ANALYTICS_READER_TOKEN: READER_TOKEN,
    CONCIERGE_ANALYTICS_READER_ID: READER_ACTOR,
    CONCIERGE_ANALYTICS_READER_NAME: 'Synthetic reader',
    CONCIERGE_ANALYTICS_READER_CAPABILITIES: 'aggregate_read,coaching_review,provisional_evidence',
    CONCIERGE_ANALYTICS_READER_CASES: PERMITTED_CASE,
    CONCIERGE_ANALYTICS_READER_PROVISIONAL: PROVISIONAL_MESSAGE,
    CONCIERGE_ANALYTICS_REVIEWER_TOKEN: REVIEWER_TOKEN,
    CONCIERGE_ANALYTICS_REVIEWER_ID: REVIEWER_ACTOR,
    CONCIERGE_ANALYTICS_REVIEWER_NAME: 'Synthetic reviewer',
    CONCIERGE_ANALYTICS_REVIEWER_CAPABILITIES: 'aggregate_read,coaching_review,taxonomy_adjudication',
    CONCIERGE_ANALYTICS_REVIEWER_CASES: currentFeeCases.join(','),
  };
}

async function bootApi(scopedUrl, fixtureDir, feeProofFile) {
  apiRequire('reflect-metadata');
  const configModule = apiRequire(join(API_DIR, 'dist/concierge/config.js'));
  const compositionModule = apiRequire(join(API_DIR, 'dist/concierge/composition.js'));
  const moduleModule = apiRequire(join(API_DIR, 'dist/concierge/module.js'));
  const { NestFactory } = apiRequire('@nestjs/core');

  const config = configModule.loadConciergeConfig(analyticsEnv(scopedUrl, fixtureDir, feeProofFile));
  const clock = { now: () => COACH_REVIEW_CLOCK };
  const composition = await compositionModule.createConciergeComposition({ config: { ...config, recoveryIntervalMs: 0 }, clock, log: () => undefined });
  const app = await NestFactory.create(moduleModule.ConciergeModule.register(composition), { logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { app, composition, apiUrl: `http://127.0.0.1:${port}` };
}

async function bootWeb(apiUrl) {
  const port = await freePort();
  const handle = start(
    'coach-reviews-web',
    process.execPath,
    [join(WEB_DIR, 'node_modules/@remix-run/serve/dist/cli.js'), join(WEB_DIR, 'build/server/index.js')],
    {
      cwd: WEB_DIR,
      env: { TEEKIROL_API_URL: apiUrl, PORT: String(port), NODE_ENV: 'production' },
    },
  );
  const webUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor('coach-reviews-web', `${webUrl}/operator/coach`, {
      timeoutMs: 45_000,
      accept: (response) => response.status < 500,
    });
  } catch (error) {
    await stop(handle);
    throw error;
  }
  return { handle, webUrl };
}

async function settle(composition, passes = 140) {
  let last = null;
  let pendingWork = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < passes; attempt += 1) {
    const report = await composition.runMaintenance();
    last = report.analytics;
    if (last === null) throw new Error('the composition reported no analytics pass');
    if (last.errors.length > 0) {
      // A definition or inventory failure is part of the run's evidence, not a reason to loop.
      break;
    }
    pendingWork = last.counts?.pendingWork ?? 0;
    if (pendingWork === 0 && last.backfill?.state === 'completed') break;
    await sleep(5);
  }
  return { summary: last, pendingWork };
}

// ---------------------------------------------------------------------------
// Checks over one tenant
// ---------------------------------------------------------------------------

function windowFacts(view) {
  return {
    total: view.total,
    terminal: view.terminal,
    denominator: view.denominator,
    missing: view.missing,
  };
}

function topicCounts(drivers) {
  return Object.fromEntries(
    drivers.map((driver) => [
      driver.topicId,
      { priorCount: driver.priorCount, currentCount: driver.currentCount },
    ]),
  );
}

async function topicsSection({ apiUrl, client, schema, reviewerToken }) {
  const checks = [];
  const path = `/analytics/overview?${formatInterval(COACH_REVIEW_INTERVAL)}`;
  const first = await request(apiUrl, path, { token: reviewerToken });
  const view = first.json?.data ?? null;
  if (first.status !== 200 || view === null) {
    checks.push(
      check('coach.topics.overview', { status: 200 }, { status: first.status, body: first.text.slice(0, 300) },
        'The built API must serve the two-window overview for the seeded tenant.'),
    );
    return section('coach-topics', 'Persisted Topics analytics (10+10 weeks)', checks);
  }

  checks.push(
    check(
      'coach.topics.windows',
      {
        prior: { total: 10, terminal: 10, denominator: 10, missing: 0 },
        current: { total: 10, terminal: 10, denominator: 10, missing: 0 },
      },
      { prior: windowFacts(view.trend.prior), current: windowFacts(view.trend.current) },
      'Ten tickets were seeded in each complete week and every one was assigned by the worker, so both denominators are ten.',
      [path],
    ),
  );
  checks.push(
    check(
      'coach.topics.ready',
      { comparable: true, ready: true, rankingAllowed: true, mapping: TAXONOMY },
      {
        comparable: view.trend.comparable,
        ready: view.trend.ready,
        rankingAllowed: view.trend.rankingAllowed,
        mapping: view.trend.mapping,
      },
      'Both windows are closed, the inventory is complete and every ticket settled, so the comparison ranks.',
    ),
  );
  const counts = topicCounts(view.drivers);
  checks.push(
    check(
      'coach.topics.fee-driver',
      { priorCount: 1, currentCount: 5, countChange: 4, flagged: true, shareGainPp: 40 },
      (() => {
        const driver = view.drivers.find((entry) => entry.topicId === FEE_TOPIC);
        return driver === undefined
          ? { missing: true, drivers: Object.keys(counts) }
          : {
              priorCount: driver.priorCount,
              currentCount: driver.currentCount,
              countChange: driver.countChange,
              flagged: driver.flagged,
              shareGainPp: driver.shareGainPp,
            };
      })(),
      'One fee question in the prior week and five in the current week is the seeded driver; it clears all three published thresholds.',
    ),
  );
  checks.push(
    check(
      'coach.topics.other-topic',
      { priorCount: 9, currentCount: 5 },
      counts[OTHER_TOPIC] ?? { missing: true, drivers: Object.keys(counts) },
      'The other published topic carries the remainder of each cohort, so the two topic totals reconcile with the denominators.',
    ),
  );

  // An indexed gap: the subject of one current ticket is removed, the source row is not.
  const unindexedCase = currentOtherCases[0];
  const subject = await client.analyticsSubject.findFirst({
    where: { companyId: COMPANY_A, caseId: unindexedCase },
  });
  if (subject !== null) {
    await client.analyticsSubject.deleteMany({
      where: { companyId: COMPANY_A, subjectId: subject.subjectId },
    });
  }
  const unindexed = await request(apiUrl, path, { token: reviewerToken });
  const unindexedView = unindexed.json?.data ?? null;
  checks.push(
    check(
      'coach.topics.unindexed-hides-ranking',
      { missing: 1, denominator: null, inventoryComplete: false, rankingAllowed: false, ready: false, feeCurrentCount: 5 },
      unindexedView === null
        ? { status: unindexed.status }
        : {
            missing: unindexedView.trend.current.missing,
            denominator: unindexedView.trend.current.denominator,
            inventoryComplete: unindexedView.readiness.inventoryComplete,
            rankingAllowed: unindexedView.trend.rankingAllowed,
            ready: unindexedView.trend.ready,
            feeCurrentCount:
              unindexedView.drivers.find((entry) => entry.topicId === FEE_TOPIC)?.currentCount ?? null,
          },
      'A source ticket the index does not hold is missing work: the counts are still reported, but the comparison refuses to rank until a pass reconciles it.',
      [`removed subject for ${unindexedCase}`],
    ),
  );

  // The source row is written again, which the capture trigger turns into queued work.
  await client.$executeRawUnsafe(
    `UPDATE "${schema}"."ServiceCase" SET "status" = 'closed' WHERE "companyId" = $1::uuid AND "caseId" = $2::uuid`,
    COMPANY_A,
    unindexedCase,
  );
  const recaptured = await client.analyticsSubject.findFirst({ where: { companyId: COMPANY_A, caseId: unindexedCase } });
  if (recaptured !== null) {
    await client.analyticsWorkItem.updateMany({
      where: { companyId: COMPANY_A, subjectId: recaptured.subjectId, state: 'pending' },
      data: { nextEligibleAt: new Date(COACH_REVIEW_CLOCK) },
    });
  }
  return { checks, unindexedCase };
}

function reconciledChecks({ view, summary, pendingWork }) {
  const drivers = view?.drivers ?? [];
  const fee = drivers.find((entry) => entry.topicId === FEE_TOPIC);
  return [
    check(
      'coach.topics.reconciled',
      {
        missing: 0,
        denominator: 10,
        rankingAllowed: true,
        pendingWork: 0,
        inventoryComplete: true,
      },
      {
        missing: view?.trend.current.missing ?? null,
        denominator: view?.trend.current.denominator ?? null,
        rankingAllowed: view?.trend.rankingAllowed ?? null,
        pendingWork,
        inventoryComplete: view?.readiness.inventoryComplete ?? null,
      },
      'The full maintenance pass re-captured and evaluated the ticket, so the window reconciles and ranking returns.',
      [summary?.backfill?.state ?? 'no pass'],
    ),
    check(
      'coach.topics.reconciled-fee',
      { priorCount: 1, currentCount: 5 },
      fee === undefined ? { missing: true } : { priorCount: fee.priorCount, currentCount: fee.currentCount },
      'Reconciliation does not move the fee counts; it only settles the ticket that was missing.',
    ),
  ];
}

function tenantCheck({ status, body }) {
  return check(
    'coach.topics.second-tenant',
    { status: 403, leaksCase: false },
    { status, leaksCase: body.includes(TENANT_B_CASE) },
    'The same tenant session has no grant for the unrelated case id and receives a generic denial with no case data.',
  );
}

// ---------------------------------------------------------------------------
// Scope, permission and the indivisible draft
// ---------------------------------------------------------------------------

function scan(text, needles) {
  return Object.fromEntries(needles.map((needle) => [needle, text.includes(needle)]));
}

async function scopeSection({ apiUrl, webUrl, readerToken, reviewerToken }) {
  const checks = [];
  const overviewPath = `/analytics/overview?${formatInterval(COACH_REVIEW_INTERVAL)}`;
  const overview = await request(apiUrl, overviewPath, { token: readerToken });
  const view = overview.json?.data ?? null;
  const fee = view?.drivers.find((entry) => entry.topicId === FEE_TOPIC) ?? null;
  checks.push(
    check(
      'coach.scope.reader-counts',
      {
        status: 200,
        feeCurrentCount: 5,
        withheldExamples: 2,
        exampleCaseIds: [PERMITTED_CASE],
        observationWithheld: true,
      },
      {
        status: overview.status,
        feeCurrentCount: fee?.currentCount ?? null,
        withheldExamples: fee?.withheldExamples ?? null,
        exampleCaseIds: fee?.examples.map((example) => example.caseId) ?? [],
        observationWithheld: (fee?.observation ?? null) === '',
      },
      'Cohort counts are tenant data and stay whole; examples are filtered to the one case this reader may read and the indivisible description is withheld whole.',
      [overviewPath],
    ),
  );
  const forbidden = [FORBIDDEN_CASES[0], FORBIDDEN_CASES[1], DRAFT_SNIPPET, REVIEW_RATIONALE];
  checks.push(
    check(
      'coach.scope.overview-no-forbidden',
      { leaked: {} },
      { leaked: Object.fromEntries(Object.entries(scan(overview.text, forbidden)).filter(([, hit]) => hit)) },
      'The aggregate payload names neither of the cases the reader may not read, nor the draft text or a reviewer’s words.',
    ),
  );

  const permitted = await request(apiUrl, `/analytics/cases/${PERMITTED_CASE}`, { token: readerToken });
  checks.push(
    check(
      'coach.scope.reader-case',
      { status: 200, caseId: PERMITTED_CASE, forbiddenAbsent: true },
      {
        status: permitted.status,
        caseId: permitted.json?.data?.subject?.caseId ?? null,
        forbiddenAbsent: forbidden.every((value) => !permitted.text.includes(value)),
      },
      'Case detail needs read authority over that case, which the reader holds for exactly one of the draft’s cases.',
    ),
  );

  const denied = await Promise.all(FORBIDDEN_CASES.map((caseId) =>
    request(apiUrl, `/analytics/cases/${caseId}`, { token: readerToken })));
  checks.push(check('coach.scope.forbidden-case-detail',
    { statuses: [403, 403], leaked: false },
    { statuses: denied.map(({ status }) => status), leaked: denied.some(({ text }) => forbidden.some((value) => text.includes(value))) },
    'The reader cannot drill into either of the other two contributing cases.'));

  const proposal = await request(apiUrl, `/analytics/proposals/${PROPOSAL_EDITS}`, { token: readerToken });
  const proposalView = proposal.json?.data ?? null;
  checks.push(
    check(
      'coach.scope.proposal-shell',
      {
        status: 200,
        text: null,
        supportingCaseIds: [PERMITTED_CASE],
        withheldSupportingCases: 2,
        historyReasons: ['', ''],
        reviewable: false,
        forbiddenAbsent: true,
      },
      {
        status: proposal.status,
        text: proposalView?.text ?? null,
        supportingCaseIds: proposalView?.supportingCaseIds ?? [],
        withheldSupportingCases: proposalView?.withheldSupportingCases ?? null,
        historyReasons: proposalView?.history.map((entry) => entry.reason) ?? [],
        reviewable: proposalView?.reviewable ?? null,
        forbiddenAbsent: FORBIDDEN_CASES.every((id) => !proposal.text.includes(id)) &&
          !proposal.text.includes(DRAFT_SNIPPET) &&
          !proposal.text.includes(REVIEW_RATIONALE),
      },
      'A draft citing three cases is published whole or as a redacted shell: state and revision stay, the text, evidence and every reviewer rationale are withheld.',
    ),
  );

  const loader = await request(webUrl, `/operator/coach/proposals/${PROPOSAL_EDITS}?_data=routes/operator.coach.proposals.$proposalId`, {
    cookie: sessionCookie(readerToken),
  });
  checks.push(
    check(
      'coach.scope.loader',
      { status: 200, forbiddenAbsent: true },
      {
        status: loader.status,
        forbiddenAbsent: FORBIDDEN_CASES.every((id) => !loader.text.includes(id)) &&
          !loader.text.includes(DRAFT_SNIPPET) &&
          !loader.text.includes(REVIEW_RATIONALE),
      },
      'The Remix loader receives the already-authorized shell; it cannot add a case, a snippet or a rationale the API withheld.',
    ),
  );

  const rendered = await request(webUrl, `/operator/coach/proposals/${PROPOSAL_EDITS}`, {
    cookie: sessionCookie(readerToken),
  });
  checks.push(
    check(
      'coach.scope.rendered',
      { status: 200, forbiddenAbsent: true, rendersShell: true },
      {
        status: rendered.status,
        forbiddenAbsent: FORBIDDEN_CASES.every((id) => !rendered.text.includes(id)) &&
          !rendered.text.includes(DRAFT_SNIPPET) &&
          !rendered.text.includes(REVIEW_RATIONALE),
        rendersShell: /Coaching draft/.test(rendered.text),
      },
      'The rendered page carries the same shell; a withheld draft leaves no case id, snippet or mixed rationale in the HTML.',
    ),
  );

  const forbiddenPage = await request(webUrl, `/operator/coach?${formatInterval(COACH_REVIEW_INTERVAL)}`, {
    cookie: sessionCookie(OPERATOR_TOKEN),
  });
  checks.push(
    check(
      'coach.scope.web-forbidden',
      { status: 200, deniedCopy: true, showsCounts: false },
      {
        status: forbiddenPage.status,
        deniedCopy: /You do not have Coach analytics access/i.test(forbiddenPage.text),
        showsCounts: /Comparable|Current week|prior week/i.test(forbiddenPage.text),
      },
      'An ordinary operator grant does not confer aggregate access. The console displays the same refusal.',
    ),
  );

  const granted = await request(apiUrl, `/analytics/provisional/${PROVISIONAL_MESSAGE}`, { token: readerToken });
  checks.push(
    check('coach.scope.provisional-granted', { status: 200 }, { status: granted.status },
      'The reader’s provisional grant names this message, so its own evidence may be read.'),
  );
  const ungranted = await request(apiUrl, `/analytics/provisional/${UNGRANTED_PROVISIONAL}`, { token: readerToken });
  checks.push(
    check('coach.scope.provisional-ungranted', { status: 403 }, { status: ungranted.status },
      'The grant names messages, not a capability alone: a different unclaimed conversation is refused even though the reader holds the capability.'),
  );
  const noGrant = await request(apiUrl, `/analytics/provisional/${PROVISIONAL_MESSAGE}`, { token: reviewerToken });
  checks.push(
    check('coach.scope.provisional-no-grant', { status: 403 }, { status: noGrant.status },
      'A session without the provisional evidence grant is refused before the port is asked.'),
  );
  const signedOut = await request(apiUrl, `/analytics/overview?${formatInterval(COACH_REVIEW_INTERVAL)}`);
  checks.push(
    check('coach.scope.unauthorized', { status: 401 }, { status: signedOut.status },
      'No session means no company and no grant; the route answers 401, not an empty report.'),
  );
  const signedOutPage = await request(webUrl, '/operator/coach');
  checks.push(
    check(
      'coach.scope.web-signed-out',
      { status: 200, signedOutCopy: true },
      { status: signedOutPage.status, signedOutCopy: /Sign in/i.test(signedOutPage.text) },
      'The console asks a signed-out visitor to sign in and renders nothing from a fallback identity.',
    ),
  );

  return checks;
}

// ---------------------------------------------------------------------------
// Persisted coaching review
// ---------------------------------------------------------------------------

async function reviewRows(client, proposalId) {
  return client.analyticsProposalReview.findMany({
    where: { companyId: COMPANY_A, proposalId },
    orderBy: [{ revision: 'asc' }, { decidedAt: 'asc' }, { reviewId: 'asc' }],
  });
}

async function reviewsSection({ apiUrl, client, schema, evidence }) {
  const checks = [];
  const subjects = await client.analyticsSubject.findMany({
    where: { companyId: COMPANY_A, caseId: { in: DRAFT_CASES } },
  });
  const generation = evidenceGeneration(subjects);
  const businessBefore = await businessCounts(client, schema);
  const post = (proposalId, body) =>
    request(apiUrl, `/analytics/proposals/${proposalId}/reviews`, {
      token: REVIEWER_TOKEN,
      method: 'POST',
      body,
    });

  const seeded = await client.analyticsCoachingProposal.findFirst({
    where: { companyId: COMPANY_A, proposalId: PROPOSAL_EDITS },
  });
  checks.push(
    check(
      'coach.reviews.seed',
      { revision: 1, state: 'draft', generation },
      { revision: seeded?.revision ?? null, state: seeded?.state ?? null, generation },
      'The draft starts at revision one in draft state, citing the current evidence generation of its three source cases.',
    ),
  );

  const editsKey = 'coach-review-edits-1';
  const edits = await post(PROPOSAL_EDITS, {
    revision: 1,
    evidenceGeneration: generation,
    requestKey: editsKey,
    decision: 'request_edits',
    reason: 'Name the quoted fee in the first line.',
  });
  checks.push(
    check(
      'coach.reviews.request-edits',
      { status: 200, state: 'edits_requested', replayed: false },
      {
        status: edits.status,
        state: edits.json?.data?.state ?? null,
        replayed: edits.json?.data?.replayed ?? null,
      },
      'A reviewer’s request for edits is committed against the exact revision and evidence generation the draft showed.',
    ),
  );

  const afterEdits = await reviewRows(client, PROPOSAL_EDITS);
  const proposalAfterEdits = await client.analyticsCoachingProposal.findFirst({
    where: { companyId: COMPANY_A, proposalId: PROPOSAL_EDITS },
  });
  checks.push(
    check(
      'coach.reviews.request-edits-persisted',
      { rows: 1, decisions: ['request_edits'], proposalRevision: 2, proposalState: 'edits_requested' },
      {
        rows: afterEdits.length,
        decisions: afterEdits.map((row) => row.decision),
        proposalRevision: proposalAfterEdits?.revision ?? null,
        proposalState: proposalAfterEdits?.state ?? null,
      },
      'The decision is a persisted review row and the proposal itself moves, so no client-side state is trusted.',
      [editsKey],
    ),
  );

  // The edit the submitter would make through the (not yet exposed) edit route: a second
  // revision of the same draft with different text. The review below is the real one.
  await client.analyticsProposalRevision.create({
    data: {
      companyId: COMPANY_A,
      proposalId: PROPOSAL_EDITS,
      revision: 2,
      observedPattern: EDIT_SNIPPET,
      baseline: 'One fee question in the prior week; four in the current week.',
      recommendation: EDIT_SNIPPET,
      trialMetric: 'Fee questions answered in the first reply.',
      limitations: 'Synthetic fixture only; no customer text is copied into this file.',
      supportingCases: [...DRAFT_CASES],
      evidence,
      proposedOwnerActorId: null,
      authorActorId: SUBMITTER_ACTOR,
      createdAt: COACH_REVIEW_CLOCK,
    },
  });
  const edited = await client.analyticsProposalRevision.findFirst({
    where: { companyId: COMPANY_A, proposalId: PROPOSAL_EDITS, revision: 2 },
  });
  checks.push(
    check(
      'coach.reviews.revision-two',
      { revision: 2, text: EDIT_SNIPPET },
      { revision: edited?.revision ?? null, text: edited?.observedPattern ?? null },
      'The revision the next decision reviews is a real stored revision, not the first draft under a new number.',
    ),
  );

  const acceptBody = {
    revision: 2,
    evidenceGeneration: generation,
    requestKey: 'coach-review-accept-2',
    decision: 'accept',
    reason: REVIEW_RATIONALE,
  };
  const accepted = await post(PROPOSAL_EDITS, acceptBody);
  checks.push(
    check(
      'coach.reviews.accept',
      { status: 200, state: 'accepted', replayed: false },
      {
        status: accepted.status,
        state: accepted.json?.data?.state ?? null,
        replayed: accepted.json?.data?.replayed ?? null,
      },
      'A second reviewer accepts the actual second revision, so the decision binds what the submitter wrote, not the superseded draft.',
    ),
  );

  const afterAccept = await reviewRows(client, PROPOSAL_EDITS);
  const proposalAfterAccept = await client.analyticsCoachingProposal.findFirst({
    where: { companyId: COMPANY_A, proposalId: PROPOSAL_EDITS },
  });
  checks.push(
    check(
      'coach.reviews.accept-persisted',
      {
        rows: 2,
        revisions: [1, 2],
        decisions: ['request_edits', 'accept'],
        proposalRevision: 3,
        proposalState: 'accepted',
      },
      {
        rows: afterAccept.length,
        revisions: afterAccept.map((row) => row.revision),
        decisions: afterAccept.map((row) => row.decision),
        proposalRevision: proposalAfterAccept?.revision ?? null,
        proposalState: proposalAfterAccept?.state ?? null,
      },
      'Two decisions on two distinct revisions are two rows; the proposal’s own compare-and-swap counter records both transitions.',
    ),
  );

  const replay = await post(PROPOSAL_EDITS, acceptBody);
  const afterReplay = await reviewRows(client, PROPOSAL_EDITS);
  const replayed = replay.status === 200 && replay.json?.data?.replayed === true;
  checks.push(
    check(
      'coach.reviews.replay-no-duplicate',
      { rows: 2, state: 'accepted', secondDecision: false },
      {
        rows: afterReplay.length,
        state: replay.json?.data?.state ?? proposalAfterAccept?.state ?? null,
        secondDecision: afterReplay.length > 2,
      },
      'An exact retry of a committed decision never records a second row or a second transition.',
      [acceptBody.requestKey],
    ),
  );
  checks.push(check('coach.reviews.replay-receipt',
    { replayed: true, same: true },
    { replayed, same: replay.json?.data?.recordId === accepted.json?.data?.recordId },
    'The identical replay receives the previously committed receipt.', [acceptBody.requestKey]));

  const sameKey = await post(PROPOSAL_RACE, {
    revision: 1,
    evidenceGeneration: generation,
    requestKey: editsKey,
    decision: 'accept',
    reason: 'A different decision under a key already used.',
  });
  const raceKeyRows = await reviewRows(client, PROPOSAL_RACE);
  checks.push(
    check(
      'coach.reviews.same-key-different-content',
      { status: 409, rows: 0 },
      { status: sameKey.status, rows: raceKeyRows.length },
      'Reusing a request key for a different proposal or decision is refused and records nothing.',
      [editsKey],
    ),
  );

  const stale = await post(PROPOSAL_RACE, {
    revision: 9,
    evidenceGeneration: generation,
    requestKey: 'coach-review-stale-1',
    decision: 'accept',
    reason: 'Reviewing a revision that is not current.',
  });
  const staleRows = await reviewRows(client, PROPOSAL_RACE);
  checks.push(
    check(
      'coach.reviews.stale-revision',
      { status: 409, code: 'stale_claim', rows: 0 },
      {
        status: stale.status,
        code: stale.json?.error?.code ?? null,
        rows: staleRows.length,
      },
      'A decision against a revision the reviewer was not shown is refused before the store is asked.',
    ),
  );

  const movedEvidence = await post(PROPOSAL_RACE, {
    revision: 1,
    evidenceGeneration: generation + 1,
    requestKey: 'coach-review-stale-evidence',
    decision: 'accept',
    reason: 'The claimant supplied a different evidence generation.',
  });
  checks.push(check('coach.reviews.stale-evidence', { status: 409, records: 0 },
    { status: movedEvidence.status, records: (await reviewRows(client, PROPOSAL_RACE)).length },
    'A substituted evidence generation is rejected and records no review.'));
  const self = await post(PROPOSAL_SELF, {
    revision: 1,
    evidenceGeneration: generation,
    requestKey: 'coach-review-self-1',
    decision: 'accept',
    reason: 'Approving my own draft.',
  });
  const selfRows = await reviewRows(client, PROPOSAL_SELF);
  checks.push(
    check(
      'coach.reviews.self-review',
      { status: 403, rows: 0 },
      { status: self.status, rows: selfRows.length },
      'The submitter cannot decide their own draft, and the refusal leaves no row.',
    ),
  );

  const raceAccept = post(PROPOSAL_RACE, {
    revision: 1,
    evidenceGeneration: generation,
    requestKey: 'coach-race-accept-1',
    decision: 'accept',
    reason: 'Racing accept.',
  });
  const raceReject = post(PROPOSAL_RACE, {
    revision: 1,
    evidenceGeneration: generation,
    requestKey: 'coach-race-reject-1',
    decision: 'reject',
    reason: 'Racing reject.',
  });
  const [first, second] = await Promise.all([raceAccept, raceReject]);
  const raceRows = await reviewRows(client, PROPOSAL_RACE);
  const raceProposal = await client.analyticsCoachingProposal.findFirst({
    where: { companyId: COMPANY_A, proposalId: PROPOSAL_RACE },
  });
  const outcomes = [first, second].map((response) => response.status).sort((left, right) => left - right);
  checks.push(
    check(
      'coach.reviews.racing-decisions',
      { statuses: [200, 409], committed: 1, rows: 1, decidedState: 'accepted' },
      {
        statuses: outcomes,
        committed: outcomes.filter((status) => status === 200).length,
        rows: raceRows.length,
        decidedState: raceRows[0]?.decision === 'accept' ? 'accepted' : raceRows[0]?.decision === 'reject' ? 'rejected' : null,
      },
      'Two reviewers race on one revision: the row lock plus compare-and-swap let exactly one commit, and the loser is told the claim is stale.',
    ),
  );
  const raceTransition = raceRows[0]?.decision === 'accept' ? 'accepted' : 'rejected';
  checks.push(
    check(
      'coach.reviews.racing-transition',
      { proposalState: raceTransition, proposalRevision: 2 },
      { proposalState: raceProposal?.state ?? null, proposalRevision: raceProposal?.revision ?? null },
      'The single committed decision is the one the proposal records; the refused racing decision changed nothing.',
    ),
  );

  const businessAfter = await businessCounts(client, schema);
  checks.push(
    check(
      'coach.reviews.business-unchanged',
      { before: businessBefore, after: businessBefore },
      { before: businessBefore, after: businessAfter },
      'Reviews write analytics rows only: no case, message, operation, proposal, delivery or audit row changes.',
    ),
  );

  return checks;
}

// ---------------------------------------------------------------------------
// Fee disclosure through the persisted driver
// ---------------------------------------------------------------------------

async function feeSection({ apiUrl, client, reviewerToken, outDir, receipts, sentOnlyMessageId, missingQuoteMessageId }) {
  const checks = [];
  const path = `/analytics/overview?${formatInterval(COACH_REVIEW_INTERVAL)}`;
  const response = await request(apiUrl, path, { token: reviewerToken });
  const view = response.json?.data ?? null;
  const driver = view?.drivers.find((entry) => entry.topicId === FEE_TOPIC) ?? null;
  const generated = await client.analyticsCoachingProposal.findMany({
    where: { companyId: COMPANY_A, patternId: 'fee_disclosure' },
  });
  const draft = generated[0] === undefined ? null : await client.analyticsProposalRevision.findFirst({
    where: { companyId: COMPANY_A, proposalId: generated[0].proposalId, revision: 1 },
  });
  const numbers = /comparable offers (\d+), fee questions (\d+), omissions (\d+)/.exec(draft?.baseline ?? '');
  checks.push(check('coach.fee.maintenance-draft',
    { proposals: 1, revision: 1, cases: DRAFT_CASES, citedSources: 3 },
    {
      proposals: generated.length, revision: draft?.revision ?? null,
      cases: draft?.supportingCases ?? [],
      citedSources: new Set((draft?.evidence ?? []).map((pointer) => pointer.caseId)).size,
    },
    'Normal maintenance derives one coaching proposal across three independently evidenced omission sources.',
    [draft?.proposalId ?? 'no generated proposal']));
  checks.push(check('coach.fee.reduction',
    { comparableOffers: 6, feeQuestions: 4, omissionFindings: 3 },
    numbers === null ? { status: response.status, draft: null } : {
      comparableOffers: Number(numbers[1]), feeQuestions: Number(numbers[2]), omissionFindings: Number(numbers[3]),
    },
    'Read the persisted draft baseline for the whole frozen comparison cohort.'));
  const controls = driver?.controls ?? [];
  const shown = receipts.find((receipt) => receipt.name === 'fee-shown');
  checks.push(check('coach.fee.controls',
    { sentOnlyExcluded: true, missingQuoteExcluded: true, shownHasNoFinding: true },
    {
      sentOnlyExcluded: controls.some((control) => control.kind === 'excluded' && control.detail.includes(sentOnlyMessageId)),
      missingQuoteExcluded: controls.some((control) => control.kind === 'excluded' && control.detail.includes(missingQuoteMessageId)),
      shownHasNoFinding: controls.some((control) => control.kind === 'comparable_without_finding' &&
        control.detail.includes(shown?.offerMessageId ?? 'unavailable') && control.detail.includes('quoted fee')),
    },
    'The directly scoped API shows why the sent-only, invalid quote and independently delivered fee-present offers do not become omission findings.'));

  const receiptFile = writeReceiptFixture(outDir, receipts);
  checks.push(
    check(
      'coach.fee.receipt-fixture',
      { receipts: 7, distinctIds: true, distinctFromOffers: true },
      {
        receipts: receiptFile.document.receipts.length,
        distinctIds: new Set(receiptFile.document.receipts.map((entry) => entry.receiptId)).size ===
          receiptFile.document.receipts.length,
        distinctFromOffers: receiptFile.document.receipts.every(
          (entry) => entry.receiptId !== entry.offerMessageId,
        ),
      },
      'The delivery receipts are supplied by an independent local fixture path and are never copied from the application.',
      [receiptFile.file],
    ),
  );

  const persisted = await client.caseMessage.findMany({
    where: { companyId: COMPANY_A, messageId: { in: receiptFile.document.receipts.map((entry) => entry.offerMessageId) } },
  });
  const byId = new Map(persisted.map((message) => [message.messageId, message]));
  const receiptMatches = receiptFile.document.receipts.map((receipt) => {
    const message = byId.get(receipt.offerMessageId);
    return message !== undefined &&
      message.direction === 'outbound' &&
      message.caseId === receipt.caseId &&
      message.deliveryAuthenticated === true &&
      message.deliveryId === receipt.receiptId &&
      message.receivedAt !== null &&
      message.receivedAt.toISOString() === receipt.deliveredAt;
  });
  checks.push(
    check(
      'coach.fee.receipts-authenticated',
      { fixtures: receiptFile.document.receipts.length, matched: receiptFile.document.receipts.length },
      { fixtures: receiptFile.document.receipts.length, matched: receiptMatches.filter(Boolean).length },
      'Every fixture receipt names an authenticated outbound message, at the instant and with the id the fixture recorded; a `sent` status alone would not match.',
    ),
  );

  return checks;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** Attach an earlier canonical customer turn and keep unrelated assignment revisions fixed. */
async function restatementSection({ apiUrl, composition, client }) {
  const { createConciergeStore } = apiRequire('@teekirol/db');
  const clock = () => new Date(COACH_REVIEW_CLOCK);
  const store = createConciergeStore({ prisma: client, clock });
  const caseId = currentOtherCases[1];
  const messageId = nextMessageId();
  const receivedAt = '2026-03-11T12:00:00.000Z';
  const topicRows = () => client.$queryRaw`
    SELECT s."caseId", a."revision", a."primaryTopicId", a."secondaryTopicIds"
    FROM "AnalyticsSubject" s JOIN LATERAL (
      SELECT "revision", "primaryTopicId", "secondaryTopicIds"
      FROM "AnalyticsTopicAssignment"
      WHERE "companyId" = s."companyId" AND "subjectId" = s."subjectId"
      ORDER BY "revision" DESC LIMIT 1
    ) a ON true
    WHERE s."companyId" = ${COMPANY_A}::uuid AND s."caseId" IS NOT NULL
    ORDER BY s."caseId"
  `;
  const before = await topicRows();
  const message = {
    contractVersion: '1.0', companyId: COMPANY_A, messageId,
    delivery: { channel: 'web_chat', deliveryId: 'coach-restate-canonical-turn', receivedAt, authenticated: true, attempts: 1 },
    from: { channel: 'web_chat', address: 'synthetic-topic-restatement' },
    contentType: 'text', text: FEE_QUESTION_TEXT,
  };
  for (let replay = 0; replay < 2; replay += 1) {
    await store.transaction(COMPANY_A, ({ messages }) => messages.recordInbound(message));
  }
  const attached = await store.transaction(COMPANY_A, ({ messages }) => messages.attachToCase(COMPANY_A, caseId, messageId));
  await client.$executeRaw`
    UPDATE "AnalyticsWorkItem" w SET "nextEligibleAt" = ${clock()}::timestamptz
    FROM "AnalyticsSubject" s
    WHERE w."companyId" = ${COMPANY_A}::uuid AND w."companyId" = s."companyId"
      AND w."subjectId" = s."subjectId" AND s."caseId" = ${caseId}::uuid AND w."state" = 'pending'
  `;
  await settle(composition, 12);
  const after = await topicRows();
  const target = after.find((row) => row.caseId === caseId);
  const original = before.find((row) => row.caseId === caseId);
  const changed = after.filter((row) => before.find((previous) => previous.caseId === row.caseId)?.revision !== row.revision);
  const overview = await request(apiUrl, `/analytics/overview?${formatInterval(COACH_REVIEW_INTERVAL)}`, { token: REVIEWER_TOKEN });
  const fee = overview.json?.data?.drivers.find((driver) => driver.topicId === FEE_TOPIC);
  return check('coach.topics.persisted-restatement',
    {
      attached: true, changed: [caseId], priorTopic: OTHER_TOPIC, primary: FEE_TOPIC,
      secondary: [OTHER_TOPIC], priorCount: 1, currentCount: 6, priorTotal: 10, currentTotal: 10,
    },
    {
      attached, changed: changed.map((row) => row.caseId), priorTopic: original?.primaryTopicId ?? null,
      primary: target?.primaryTopicId ?? null, secondary: target?.secondaryTopicIds ?? [],
      priorCount: fee?.priorCount ?? null, currentCount: fee?.currentCount ?? null,
      priorTotal: overview.json?.data?.trend?.prior?.total ?? null,
      currentTotal: overview.json?.data?.trend?.current?.total ?? null,
    },
    'One backdated authenticated attachment moves one primary driver, keeps its prior topic as secondary, and restates only its current window.',
    [caseId, messageId]);
}

async function deletionSection({ apiUrl, webUrl, composition, client }) {
  const { createConciergeStore, createAnalyticsEvaluationRunner } = apiRequire('@teekirol/db');
  const clock = () => new Date(COACH_REVIEW_CLOCK);
  const store = createConciergeStore({ prisma: client, clock });
  const runtime = createAnalyticsEvaluationRunner({ prisma: client, companyId: COMPANY_A, clock });
  const tenant = (work) => store.transaction(COMPANY_A, work);
  const proposalPath = `/analytics/proposals/${PROPOSAL_EDITS}`;
  const casePath = `/analytics/cases/${PERMITTED_CASE}`;
  const proposal = () => request(apiUrl, proposalPath, { token: REVIEWER_TOKEN });
  const detail = () => request(apiUrl, casePath, { token: REVIEWER_TOKEN });
  const render = () => request(webUrl, `/operator/coach/proposals/${PROPOSAL_EDITS}`, { cookie: sessionCookie(REVIEWER_TOKEN) });
  const [before, beforeHtml] = await Promise.all([proposal(), render()]);
  const subject = await client.analyticsSubject.findFirstOrThrow({
    where: { companyId: COMPANY_A, caseId: PERMITTED_CASE },
  });
  await client.analyticsWorkItem.updateMany({
    where: { companyId: COMPANY_A, subjectId: subject.subjectId, component: 'qa' },
    data: { state: 'pending', nextEligibleAt: clock() },
  });
  const claim = await runtime.transaction((evaluation) =>
    evaluation.claim({ component: 'qa', claimedBy: 'coach-before-deletion', leaseMs: 60_000 }));
  const claimedCase = claim?.subject?.caseId;
  const deletion = await tenant(({ analytics }) => analytics.retention.recordDeletionEpoch({
    scope: 'case', scopeId: PERMITTED_CASE, reason: 'fixture_evidence_deletion',
    effectiveAt: COACH_REVIEW_CLOCK, recordedAt: COACH_REVIEW_CLOCK,
  }));
  let stalePublication = false;
  if (claim !== null && claimedCase === PERMITTED_CASE) {
    try {
      await runtime.transaction((evaluation) => evaluation.publishAssessment({ claim }));
    } catch (error) {
      stalePublication = error?.code === 'stale' || error?.code === 'stale_claim';
    }
  }
  await tenant(({ analytics }) => analytics.inventory.runBackfill({ pageSize: 2, maxPages: 30 }));
  await composition.runMaintenance();
  const [after, afterDetail, afterHtml] = await Promise.all([proposal(), detail(), render()]);
  const [active] = await client.$queryRaw`
    SELECT count(*)::int AS n FROM "AnalyticsEvidenceLink"
      WHERE "companyId"=${COMPANY_A}::uuid AND "subjectId"=${subject.subjectId}::uuid AND "deletedAt" IS NULL
  `;
  const content = [EDIT_SNIPPET, REVIEW_RATIONALE];
  const noText = (response) => content.every((text) => !response.text.includes(text));
  const afterView = afterDetail.json?.data;
  return [
    check('coach.retention.persisted-deletion',
      {
        beforeApi: true, beforeRemix: true, epoch: 1, sawClaim: true, stalePublication: true,
        apiNoText: true, remixNoText: true, activeEvidence: 0, qaTotalWithheld: true, evidence: 0,
      },
      {
        beforeApi: content.every((text) => before.text.includes(text)),
        beforeRemix: beforeHtml.text.includes(EDIT_SNIPPET),
        epoch: deletion.epoch, sawClaim: claimedCase === PERMITTED_CASE, stalePublication,
        apiNoText: noText(after), remixNoText: noText(afterHtml), activeEvidence: active.n,
        qaTotalWithheld: afterDetail.status === 200 && afterView?.assessment?.total?.kind !== 'scored',
        evidence: after.json?.data?.evidence?.length ?? -1,
      },
      'Case deletion fences a previously claimed assessment, removes the granted coaching and QA evidence, and remains effective through a fresh scan and Remix reload.',
      [PERMITTED_CASE, PROPOSAL_EDITS]),
  ];
}

function runIdFrom(options) {
  return options.run ?? `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

function outputDirectory(run) {
  return join(process.env.HOME ?? '.', '.cache', 'teekirol-coach-persisted', run);
}

/**
 * Run the persisted Coach checks and return report sections.
 *
 * `options.databaseUrl` overrides `COACH_DATABASE_URL` / `DATABASE_URL`; a non-loopback URL is
 * refused by `env.mjs` before anything is created. `options.outDir` must be outside the
 * repository, and every fixture this module writes lives there.
 */
export async function persistedReviewSections(options = {}) {
  const problems = persistedReviewPreflight();
  if (problems.length > 0) {
    return [
      section('coach-persisted', 'Persisted Coach analytics', [
        pending(
          'coach.persisted.build',
          `${problems.join('; ')}. The persisted checks run the built API and console, so a source-only tree has nothing to exercise.`,
          { builds: false },
        ),
      ]),
    ];
  }

  let configured;
  try {
    configured = options.databaseUrl === undefined ? databaseUrl() : withSchema(options.databaseUrl, 'public');
  } catch (error) {
    return [
      section('coach-persisted', 'Persisted Coach analytics', [
        check(
          'coach.persisted.loopback',
          { refusedNonLoopback: true },
          { refusedNonLoopback: false, error: error instanceof Error ? error.message : String(error) },
          'The persisted rehearsal runs only against a disposable loopback database.',
        ),
      ]),
    ];
  }
  if (configured === null || configured === '') {
    return [
      section('coach-persisted', 'Persisted Coach analytics', [
        pending(
          'coach.persisted.database',
          'No loopback database URL was configured. Set COACH_DATABASE_URL (or DATABASE_URL) to a disposable local PostgreSQL; a non-loopback host is refused.',
          { requiredEntryPoint: 'prisma migrate deploy on a disposable loopback schema' },
        ),
      ]),
    ];
  }

  const run = runIdFrom(options);
  const schema = `coach_reviews_${run}`;
  const scopedUrl = withSchema(configured, schema);
  const outDir = options.outDir === undefined ? outputDirectory(run) : options.outDir;
  const fixtureDir = join(outDir, 'fixtures');
  mkdirSync(fixtureDir, { recursive: true });

  let client = null;
  let api = null;
  let web = null;
  try {
    const migration = await migrate(scopedUrl, 'coach-reviews-migrate');
    if (!migration.ok) {
      return [
        section('coach-persisted', 'Persisted Coach analytics', [
          check(
            'coach.persisted.migration',
            { applied: true },
            { applied: false, schema, log: migration.log.slice(-1_200) },
            'The committed migrations must apply to the run’s own schema before any check can read it.',
          ),
        ]),
      ];
    }

    client = prismaClient(scopedUrl);
    await seedTenant(client);
    await seedCases(client);
    await seedReasonMessages(client);
    const feeSeed = await seedFeeCase(client);
    const feeProofFile = join(outDir, 'fee-proof-fixture.json');
    writeFileSync(feeProofFile, `${JSON.stringify(feeProofDocument(feeSeed.receipts), null, 1)}\n`);
    // The synthetic transport's independent records are held before the scoped inbox mirrors them.
    const receiptFixture = writeReceiptFixture(outDir, feeSeed.receipts);
    const { createConciergeStore } = apiRequire('@teekirol/db');
    const receiptStore = createConciergeStore({ prisma: client, clock: () => new Date(COACH_REVIEW_CLOCK) });
    await receiptStore.transaction(COMPANY_A, async ({ messages }) => {
      for (const receipt of receiptFixture.document.receipts) {
        const request = {
          companyId: COMPANY_A, caseId: receipt.caseId, messageId: receipt.offerMessageId,
          deliveryId: receipt.receiptId, receivedAt: receipt.deliveredAt,
        };
        const first = await messages.recordOutboundDeliveryReceipt(request);
        const replay = await messages.recordOutboundDeliveryReceipt(request);
        if (JSON.stringify(first) !== JSON.stringify(replay)) {
          throw new Error('A fixture receipt replay changed the authoritative transport acknowledgement.');
        }
      }
    });
    const evidence = await seedProposals(client);

    // Direct fixture capture stamps `AnalyticsWorkItem.nextEligibleAt` from database wall time,
    // while this run reads and evaluates everything at the historical COACH_REVIEW_CLOCK. Only the
    // initial fixture queue's due time is pulled back to that clock, and only for the two fixture
    // tenants: nothing here manufactures an assessment, evidence or Topic result, and the seeded
    // work still has to be published by the application's own worker.
    await client.$executeRaw`
      /* coach-fixture-queue-clock */
      UPDATE "AnalyticsWorkItem"
         SET "nextEligibleAt" = ${COACH_REVIEW_CLOCK}::timestamptz
       WHERE "companyId" IN (${COMPANY_A}::uuid, ${COMPANY_B}::uuid)
         AND "state" IN ('pending', 'retrying')
         AND "nextEligibleAt" IS NOT NULL
    `;

    api = await bootApi(scopedUrl, fixtureDir, feeProofFile);
    web = await bootWeb(api.apiUrl);

    const firstPass = await settle(api.composition);
    const topics = await topicsSection({
      apiUrl: api.apiUrl,
      client,
      schema,
      reviewerToken: REVIEWER_TOKEN,
    });

    const reconcilePass = await settle(api.composition);
    const overviewPath = `/analytics/overview?${formatInterval(COACH_REVIEW_INTERVAL)}`;
    const reconciled = await request(api.apiUrl, overviewPath, { token: REVIEWER_TOKEN });
    const tenant = await request(api.apiUrl, `/analytics/cases/${TENANT_B_CASE}`, { token: REVIEWER_TOKEN });

    const topicChecks = [
      ...topics.checks,
      ...reconciledChecks({
        view: reconciled.json?.data ?? null,
        summary: reconcilePass.summary,
        pendingWork: reconcilePass.pendingWork,
      }),
      tenantCheck({ status: tenant.status, body: tenant.text }),
    ];

    const reviewChecks = await reviewsSection({
      apiUrl: api.apiUrl,
      client,
      schema,
      evidence,
    });
    const scopeChecks = await scopeSection({
      apiUrl: api.apiUrl,
      webUrl: web.webUrl,
      readerToken: READER_TOKEN,
      reviewerToken: REVIEWER_TOKEN,
    });
    const feeChecks = await feeSection({
      apiUrl: api.apiUrl,
      client,
      reviewerToken: REVIEWER_TOKEN,
      outDir,
      receipts: feeSeed.receipts,
      sentOnlyMessageId: feeSeed.sentOnlyMessageId,
      missingQuoteMessageId: feeSeed.missingQuoteMessageId,
    });

    const restatement = await restatementSection({ apiUrl: api.apiUrl, composition: api.composition, client })
      .catch((error) => check('coach.topics.persisted-restatement', { completed: true },
        { completed: false }, error instanceof Error ? error.message : String(error)));
    topicChecks.push(restatement);
    const deletionChecks = await deletionSection({
      apiUrl: api.apiUrl, webUrl: web.webUrl, composition: api.composition, client,
    }).catch((error) => [check('coach.retention.persisted-deletion', { completed: true },
      { completed: false }, error instanceof Error ? error.message : String(error))]);
    const environment = {
      schema,
      clock: COACH_REVIEW_CLOCK,
      interval: COACH_REVIEW_INTERVAL,
      outDir,
      feeProofFile,
      maintenance: {
        first: firstPass.summary?.backfill?.state ?? null,
        reconciled: reconcilePass.summary?.backfill?.state ?? null,
        pendingWork: reconcilePass.pendingWork,
      },
    };
    return [
      section('coach-topics', 'Persisted Topics analytics (10+10 weeks)', topicChecks, environment),
      section('coach-reviews', 'Persisted coaching review', reviewChecks, environment),
      section('coach-scope', 'Scoped permission and the indivisible draft', scopeChecks, environment),
      section('coach-fee', 'Pinned fee proof and independent receipts', feeChecks, environment),
      section('coach-deletion', 'Persisted deletion and stale publication', deletionChecks, environment),
    ];
  } catch (error) {
    const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
    return [
      section('coach-persisted', 'Persisted Coach analytics', [
        check(
          'coach.persisted.run',
          { completed: true },
          { completed: false, error: message.slice(0, 2_000) },
          'An exception is reported as a failed section rather than an empty pass: the seeded world, the migrated schema and the two listeners must all come up before any requirement can be observed.',
        ),
      ]),
    ];
  } finally {
    if (web !== null) {
      try {
        await stop(web.handle);
      } catch {
        // A listener that already exited is not a check result.
      }
    }
    if (api !== null) {
      try {
        await api.app.close();
      } catch {
        // Nest shutdown is best effort here; the composition is stopped next.
      }
      try {
        await api.composition.stop();
      } catch {
        // The composition fences its own pass; nothing is left to await twice.
      }
    }
    if (client !== null) {
      if (process.env.COACH_KEEP_SCHEMA !== '1') {
        try {
          await client.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } catch {
          // A schema that was never created has nothing to drop.
        }
      }
      try {
        await client.$disconnect();
      } catch {
        // The pool is already closed by a failed boot.
      }
    }
  }
}

export const runPersistedReviews = persistedReviewSections;
