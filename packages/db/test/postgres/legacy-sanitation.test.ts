/**
 * PostgreSQL suite: the legacy sanitation pass.
 *
 * These are database guarantees, so every case runs against a real migrated database: the
 * compare-and-swap cursor that gives one writer a slice, the lease that keeps a second operator
 * out, the idempotent re-decision that appends nothing twice, and the read projection that
 * withholds a quarantined legacy detail and serves a public identifier instead of a stored one.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deterministicGuardId } from '@teekirol/guardrails';
import { GUARD_DETECTOR_RELEASE, GUARD_RULESET_RELEASE } from '@teekirol/shared-types';

import { GuardDecisionService } from '@teekirol/guardrails';
import { PrismaClient } from '@prisma/client';

import {
  LayerRefusal,
  projectLegacyIdentifiers,
  runSanitation,
  type SanitationProgress,
} from '../../src/index.js';
import {
  COMPANY_A,
  COMPANY_B,
  freshHarness,
  testDatabaseUrl,
  type Harness,
} from '../support/harness.js';

const NOW = '2026-03-04T02:15:00.000Z';
const DATASET = 'legacy-sanitation-test';
const CASE_ID = '11111111-1111-4111-8111-000000000001';
const MESSAGE_CLEAN = '11111111-1111-4111-8111-000000000101';
const MESSAGE_REDACT = '11111111-1111-4111-8111-000000000102';
const MESSAGE_BLOCK = '11111111-1111-4111-8111-000000000103';
/** An outbound reply whose claim is withheld by the sanitation pass. */
const MESSAGE_CLAIM_WITHHELD = '11111111-1111-4111-8111-000000000104';
/** An outbound reply whose claim was never the contract's shape and cannot be repaired. */
const MESSAGE_CLAIM_MALFORMED = '11111111-1111-4111-8111-000000000105';
const HANDOFF_ID = '11111111-1111-4111-8111-000000000201';
const EVENT_ID = '11111111-1111-4111-8111-000000000301';

/** Synthetic sentinels: each must be absent from every stored row after the pass. */
const EMAIL_SENTINEL = 'guest@example.invalid';
const CARD_SENTINEL = '4111 1111 1111 1111';
const AUDIT_SENTINEL = 'operator note with guest@example.invalid';

const CLEAN_TEXT = 'Please move my booking to Friday.';
/** The instant the guard-aware readers and writers were deployed for this fixture company. */
const CUTOVER = '2026-06-01T00:00:00.000Z';

async function seedLegacyRows(harness: Harness): Promise<void> {
  // The marker table has no company key, so it survives the harness truncation and is upserted.
  await harness.prisma.legacySanitationFixture.upsert({
    where: { dataset: DATASET },
    create: { dataset: DATASET, note: 'synthetic legacy sanitation rehearsal' },
    update: {},
  });

  // The case and its origin commit in one transaction. The mandatory-origin constraint is deferred
  // to commit, so the two rows only satisfy it together and neither can be written on its own.
  await harness.prisma.$transaction(async (tx) => {
    await tx.serviceCase.create({
      data: {
        caseId: CASE_ID,
        companyId: COMPANY_A,
        workflow: 'update_booking',
        requestSummary: `Move my booking, reach me at ${EMAIL_SENTINEL}`,
        requestDetails: { summary: `Card ${CARD_SENTINEL} on file`, attempts: 1 },
        primaryChannel: 'web_chat',
        verificationId: deterministicGuardId('legacy-verification', [COMPANY_A, CASE_ID]),
        verificationStatus: 'pending',
        verificationExpiresAt: new Date('2026-03-04T03:00:00.000Z'),
        lastStepId: 'request_opened',
        lastStep: 'request_opened',
        lastStepRecordedAt: new Date(NOW),
      },
    });

    // The case is written the way the parent schema wrote it, so the rehearsal declares its origin
    // explicitly: a proven legacy web-chat case, the assisted booking path, at the current writer
    // generation. Without this row the deferred constraint refuses to commit the case at all. The
    // evidence is nested, so its company and case come from the origin it belongs to.
    await tx.caseOriginRecord.create({
      data: {
        companyId: COMPANY_A,
        caseId: CASE_ID,
        origin: 'legacy_web_chat',
        capability: 'legacy_booking',
        classification: 'proven',
        writerGeneration: 2,
        classifiedAt: new Date(NOW),
        updatedAt: new Date(NOW),
        evidence: {
          create: [
            { kind: 'writer_declaration', reference: 'legacy-sanitation-rehearsal' },
          ],
        },
      },
    });
  });

  // The case is a real case: it has the one participant the contract requires, so reading it
  // through the store is a read of a valid document and not of a half-built row. The address
  // carries no sentinel: it identifies the synthetic conversation, not the customer.
  await harness.prisma.caseParticipant.create({
    data: {
      participantId: '11111111-1111-4111-8111-000000000401',
      companyId: COMPANY_A,
      caseId: CASE_ID,
      role: 'customer',
      channel: 'web_chat',
      address: 'web-chat:legacy-session',
    },
  });

  // The rows are delivery-backed inbound messages and a case-linked outbound reply, so the
  // ordinary message repository can serve them and the assertions read what a caller sees.
  const base = {
    companyId: COMPANY_A,
    caseId: CASE_ID,
    direction: 'inbound' as const,
    channel: 'web_chat' as const,
    address: 'web-chat:legacy-session',
    contentKind: 'text',
    createdAt: new Date(NOW),
    receivedAt: new Date(NOW),
    deliveryAuthenticated: true,
    deliveryAttempts: 1,
  };
  await harness.prisma.caseMessage.createMany({
    data: [
      { ...base, messageId: MESSAGE_CLEAN, text: CLEAN_TEXT, deliveryId: 'legacy-delivery-clean' },
      {
        ...base,
        messageId: MESSAGE_REDACT,
        text: `Send the options to ${EMAIL_SENTINEL}`,
        templateId: 'booking-options.v2',
        deliveryId: 'legacy-delivery-redact',
      },
      {
        companyId: COMPANY_A,
        caseId: CASE_ID,
        direction: 'outbound' as const,
        channel: 'web_chat' as const,
        address: 'web-chat:legacy-session',
        contentKind: 'text',
        createdAt: new Date(NOW),
        status: 'sent' as const,
        messageId: MESSAGE_BLOCK,
        text: `Card ${CARD_SENTINEL} was charged`,
        resolutionClaimKind: 'next_step',
        resolutionClaim: { kind: 'next_step', summary: `Call ${EMAIL_SENTINEL}` },
      },
      {
        // A grounded reference inside the claim would change under redaction, so the whole
        // claim is withheld: the row keeps its message and case link and the claim column holds
        // the fixed marker string.
        companyId: COMPANY_A,
        caseId: CASE_ID,
        direction: 'outbound' as const,
        channel: 'web_chat' as const,
        address: 'web-chat:legacy-session',
        contentKind: 'text',
        createdAt: new Date(NOW),
        status: 'delivered' as const,
        messageId: MESSAGE_CLAIM_WITHHELD,
        text: 'Your change is with the booking system.',
        resolutionClaimKind: 'action_confirmed',
        resolutionClaim: {
          kind: 'action_confirmed',
          operationId: CASE_ID,
          externalReference: `BK-${CARD_SENTINEL}`,
        },
      },
      {
        // A claim that was never one of the contract's shapes: its prose is sanitized in place
        // and its unknown key survives, so the stored value still is not a readable claim.
        companyId: COMPANY_A,
        caseId: CASE_ID,
        direction: 'outbound' as const,
        channel: 'web_chat' as const,
        address: 'web-chat:legacy-session',
        contentKind: 'text',
        createdAt: new Date(NOW),
        status: 'sent' as const,
        messageId: MESSAGE_CLAIM_MALFORMED,
        text: 'We will confirm shortly.',
        resolutionClaimKind: 'next_step',
        resolutionClaim: { kind: 'next_step', summary: `Write to ${EMAIL_SENTINEL}`, extra: 1 },
      },
    ],
  });

  await harness.prisma.handoffRecord.create({
    data: {
      handoffId: HANDOFF_ID,
      companyId: COMPANY_A,
      caseId: CASE_ID,
      createdAt: new Date(NOW),
      reason: 'customer_request',
      status: 'requested',
      requestedByKind: 'customer',
      summaryRequest: `Customer wrote from ${EMAIL_SENTINEL}`,
      summaryVerificationStatus: 'pending',
      summaryAttemptedOperationIds: [],
      summaryNextStep: `Call ${EMAIL_SENTINEL}`,
      automationPaused: true,
    },
  });

  await harness.prisma.auditEventRecord.create({
    data: {
      eventId: EVENT_ID,
      companyId: COMPANY_A,
      caseId: CASE_ID,
      occurredAt: new Date(NOW),
      kind: 'message_received',
      details: { note: AUDIT_SENTINEL, attempts: 1 },
    },
  });

  // A decision recorded by the earlier web projection path: its logical request was derived from
  // text, which is what the outward alias has to cover.
  const legacyLogical = deterministicGuardId('web-chat-materialized', [
    COMPANY_A,
    'legacy-session',
    'transcript:legacy',
    'session-fingerprint',
  ]);
  const legacyDecisionId = deterministicGuardId('guard-decision', [
    COMPANY_A,
    legacyLogical,
    'legacy_projection',
    '1',
    'allow',
    'allowed',
  ]);
  await harness.prisma.guardDecisionRecord.create({
    data: {
      decisionId: legacyDecisionId,
      companyId: COMPANY_A,
      logicalRequestId: legacyLogical,
      evaluationSequence: 1,
      stage: 'legacy_projection',
      direction: 'outbound',
      channel: 'web_chat',
      actorKind: 'service',
      settingsRevision: 0,
      rulesetRelease: 'guard.rules.1',
      detectorRelease: GUARD_DETECTOR_RELEASE,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      matchCounts: [],
      occurredAt: new Date(NOW),
    },
  });
  await harness.prisma.guardDecisionRecord.create({
    data: {
      decisionId: deterministicGuardId('guard-decision', [
        COMPANY_A,
        legacyLogical,
        'legacy_projection',
        '2',
      ]),
      companyId: COMPANY_A,
      logicalRequestId: legacyLogical,
      evaluationSequence: 2,
      stage: 'legacy_projection',
      direction: 'outbound',
      channel: 'web_chat',
      actorKind: 'service',
      settingsRevision: 0,
      rulesetRelease: 'guard.rules.1',
      detectorRelease: GUARD_DETECTOR_RELEASE,
      outcome: 'block',
      winningRule: 'replay_conflict',
      reasonCodes: ['replay_conflict'],
      checkedRules: ['replay_conflict'],
      matchCounts: [],
      previousDecisionId: legacyDecisionId,
      occurredAt: new Date('2026-03-04T02:16:00.000Z'),
    },
  });

  // The second stage the prior web path recorded: a saved reply's field preparation. Its logical
  // request was derived from the field text too, so it needs its own outward alias.
  const replyLogical = deterministicGuardId('web-chat-reply-field', [
    COMPANY_A,
    MESSAGE_REDACT,
    'nextStep',
  ]);
  await harness.prisma.guardDecisionRecord.create({
    data: {
      decisionId: deterministicGuardId('guard-decision', [
        COMPANY_A,
        replyLogical,
        'preparation',
        '1',
        'allow',
        'allowed',
      ]),
      companyId: COMPANY_A,
      logicalRequestId: replyLogical,
      evaluationSequence: 1,
      stage: 'preparation',
      direction: 'outbound',
      channel: 'web_chat',
      actorKind: 'automation',
      messageId: MESSAGE_REDACT,
      settingsRevision: 0,
      rulesetRelease: 'guard.rules.1',
      detectorRelease: GUARD_DETECTOR_RELEASE,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      matchCounts: [],
      occurredAt: new Date('2026-03-04T02:17:00.000Z'),
    },
  });

  // A decision this build recorded: content-free identifiers and a release no remediation may
  // reach, which is what proves a repeat run cannot alias newly generated identifiers.
  await harness.prisma.guardDecisionRecord.create({
    data: {
      decisionId: deterministicGuardId('guard-decision', [
        COMPANY_A,
        deterministicGuardId('web-chat-reply-field', [COMPANY_A, MESSAGE_REDACT, 'unit']),
        'preparation',
        '1',
      ]),
      companyId: COMPANY_A,
      logicalRequestId: deterministicGuardId('web-chat-reply-field', [
        COMPANY_A,
        MESSAGE_REDACT,
        'unit',
      ]),
      evaluationSequence: 1,
      stage: 'preparation',
      direction: 'outbound',
      channel: 'web_chat',
      actorKind: 'automation',
      messageId: MESSAGE_REDACT,
      settingsRevision: 0,
      rulesetRelease: GUARD_RULESET_RELEASE,
      detectorRelease: GUARD_DETECTOR_RELEASE,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      matchCounts: [],
      occurredAt: new Date(NOW),
    },
  });
}

function pass(harness: Harness, entity: SanitationProgress['entity'], extra: {
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly leaseOwner?: string;
  readonly companyId?: string;
} = {}) {
  return runSanitation(harness.prisma, {
    companyId: extra.companyId ?? COMPANY_A,
    entity,
    dataset: DATASET,
    batchSize: extra.batchSize ?? 100,
    leaseOwner: extra.leaseOwner ?? 'run-test',
    now: () => NOW,
    ...(extra.maxBatches === undefined ? {} : { maxBatches: extra.maxBatches }),
  });
}

test('the pass refuses a database that is not marked as a synthetic fixture', async () => {
  const harness = await freshHarness();
  try {
    await assert.rejects(
      () =>
        runSanitation(harness.prisma, {
          companyId: COMPANY_A,
          entity: 'case_message',
          dataset: 'not-a-fixture',
          batchSize: 10,
          leaseOwner: 'run-test',
          now: () => NOW,
        }),
      (error: unknown) => error instanceof LayerRefusal && error.code === 'fixture_dataset_required',
    );
    assert.equal(await harness.prisma.legacySanitationCursor.count(), 0);
  } finally {
    await harness.close();
  }
});

test('an interrupted pass resumes from the committed cursor and finishes once', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);

    // One row per batch, so the first call stops after the first committed row.
    const first = await pass(harness, 'case_message', { batchSize: 1, maxBatches: 1 });
    assert.equal(first.outcome, 'advanced');
    assert.equal(first.done, false);
    assert.equal(first.batches, 1);
    assert.equal(first.scanned, 1);

    const cursorRow = await harness.prisma.legacySanitationCursor.findUniqueOrThrow({
      where: { companyId_entity: { companyId: COMPANY_A, entity: 'case_message' } },
    });
    assert.equal(cursorRow.cursor, MESSAGE_CLEAN);
    assert.equal(cursorRow.completedAt, null);
    assert.equal(cursorRow.leaseOwner, null, 'a committed batch releases its lease');

    // The same company and table continue past the stored key and finish.
    const second = await pass(harness, 'case_message', { batchSize: 100 });
    assert.equal(second.outcome, 'completed');
    assert.equal(second.done, true);
    assert.equal(second.scanned, 4, 'only the rows past the cursor are read again');
    // One sanitized body and one sanitized claim, one withheld body, one withheld template and
    // the two claims the pass cannot publish.
    assert.equal(second.sanitized, 3);
    assert.equal(second.quarantined, 3);

    // A fully sanitized table reports completion and writes nothing further.
    const decisions = await harness.prisma.guardDecisionRecord.count({
      where: { companyId: COMPANY_A, stage: 'legacy_projection' },
    });
    const third = await pass(harness, 'case_message');
    assert.equal(third.outcome, 'already_completed');
    assert.equal(third.batches, 0);
    assert.equal(
      await harness.prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_A, stage: 'legacy_projection' },
      }),
      decisions,
      'a completed pass appends no second decision',
    );
  } finally {
    await harness.close();
  }
});

test('a live lease stops a second writer and leaves the slice to the first', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    // Hold the lease without moving the cursor: the second writer must be refused.
    await harness.prisma.legacySanitationCursor.create({
      data: {
        companyId: COMPANY_A,
        entity: 'case_message',
        leaseOwner: 'run-holder',
        leaseExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
      },
    });
    const blocker = await pass(harness, 'case_message', { leaseOwner: 'run-second' });
    assert.equal(blocker.outcome, 'leased');
    assert.equal(blocker.scanned, 0);
    assert.equal(
      await harness.prisma.legacyContentQuarantine.count({ where: { companyId: COMPANY_A } }),
      0,
    );

    // A stale lease past its expiry is taken over, and the slice is not lost.
    await harness.prisma.legacySanitationCursor.update({
      where: { companyId_entity: { companyId: COMPANY_A, entity: 'case_message' } },
      data: { leaseExpiresAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    const taker = await pass(harness, 'case_message', { leaseOwner: 'run-third' });
    assert.equal(taker.outcome, 'completed');
    assert.equal(taker.scanned, 5);
  } finally {
    await harness.close();
  }
});

test('a retried batch re-decides the same rows without appending twice', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    const first = await pass(harness, 'handoff');
    assert.equal(first.outcome, 'completed');
    const after = await harness.prisma.guardDecisionRecord.count({
      where: { companyId: COMPANY_A, stage: 'legacy_projection' },
    });
    const quarantine = await harness.prisma.legacyContentQuarantine.count({
      where: { companyId: COMPANY_A },
    });

    // Rewind the cursor, as a crash between the row write and the cursor move would.
    await harness.prisma.legacySanitationCursor.update({
      where: { companyId_entity: { companyId: COMPANY_A, entity: 'handoff' } },
      data: { cursor: null, completedAt: null },
    });
    const retried = await pass(harness, 'handoff');
    assert.equal(retried.outcome, 'completed');
    assert.equal(
      await harness.prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_A, stage: 'legacy_projection' },
      }),
      after,
      'the same field names the same decision, so the retry appends nothing',
    );
    assert.equal(
      await harness.prisma.legacyContentQuarantine.count({ where: { companyId: COMPANY_A } }),
      quarantine,
    );
    // The rewritten value is judged clean on the second pass, so it is not sanitized again.
    assert.ok(retried.unchanged >= 1);
  } finally {
    await harness.close();
  }
});

test('legacy content is rewritten or withheld and no sentinel survives', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    for (const entity of ['case_message', 'service_case', 'handoff', 'audit_event'] as const) {
      const progress = await pass(harness, entity);
      assert.ok(progress.outcome === 'completed' || progress.outcome === 'already_completed');
    }

    const messages = await harness.prisma.caseMessage.findMany({
      where: { companyId: COMPANY_A },
      orderBy: { messageId: 'asc' },
    });
    const clean = messages.find((row) => row.messageId === MESSAGE_CLEAN);
    const redacted = messages.find((row) => row.messageId === MESSAGE_REDACT);
    const blocked = messages.find((row) => row.messageId === MESSAGE_BLOCK);
    assert.equal(clean?.text, CLEAN_TEXT, 'a clean legacy value is untouched');
    assert.equal(redacted?.text, 'Send the options to [email]');
    assert.equal(redacted?.templateId, 'withheld');
    assert.equal(blocked?.text, '[withheld]');
    // The claim field is decided on its own: it held an address, not a card number, so its prose
    // is projected in place and its typed shape survives.
    assert.deepEqual(blocked?.resolutionClaim, { kind: 'next_step', summary: 'Call [email]' });
    assert.equal(messages.length, 5, 'quarantine keeps the row, its key and its case link');
    assert.equal(blocked?.caseId, CASE_ID);
    // A claim that cannot be published is withheld as the fixed marker, not left readable, and a
    // claim that only needs its prose projected keeps the shape it had.
    assert.deepEqual(
      messages.find((row) => row.messageId === MESSAGE_CLAIM_WITHHELD)?.resolutionClaim,
      '[withheld]',
    );
    assert.deepEqual(
      messages.find((row) => row.messageId === MESSAGE_CLAIM_MALFORMED)?.resolutionClaim,
      { kind: 'next_step', summary: 'Write to [email]', extra: 1 },
    );

    const serviceCase = await harness.prisma.serviceCase.findUniqueOrThrow({
      where: { companyId_caseId: { companyId: COMPANY_A, caseId: CASE_ID } },
    });
    assert.equal(serviceCase.requestSummary, 'Move my booking, reach me at [email]');
    assert.deepEqual(serviceCase.requestDetails, '[withheld]');

    const handoff = await harness.prisma.handoffRecord.findUniqueOrThrow({
      where: { companyId_handoffId: { companyId: COMPANY_A, handoffId: HANDOFF_ID } },
    });
    assert.equal(handoff.summaryRequest, 'Customer wrote from [email]');
    assert.equal(handoff.summaryNextStep, 'Call [email]');

    // The legacy audit row is append-only: its stored detail is untouched and the quarantine
    // record is what keeps it out of the ordinary read.
    const event = await harness.prisma.auditEventRecord.findUniqueOrThrow({
      where: { companyId_eventId: { companyId: COMPANY_A, eventId: EVENT_ID } },
    });
    assert.deepEqual(event.details, { note: AUDIT_SENTINEL, attempts: 1 });
    const withheldAudit = await harness.prisma.legacyContentQuarantine.findUnique({
      where: {
        companyId_entity_targetId_field: {
          companyId: COMPANY_A,
          entity: 'audit_event',
          targetId: EVENT_ID,
          field: 'details',
        },
      },
    });
    assert.ok(withheldAudit);
    assert.equal(withheldAudit.reason, 'pii_email');

    // No table holds a sentinel any more, including the ledger itself.
    const leaked = await harness.prisma.$queryRawUnsafe<{ count: bigint }[]>(`
      SELECT count(*)::bigint AS count FROM (
        SELECT "text"::text AS value FROM "CaseMessage" WHERE "companyId" = '${COMPANY_A}'
        UNION ALL SELECT "requestSummary"::text FROM "ServiceCase" WHERE "companyId" = '${COMPANY_A}'
        UNION ALL SELECT "requestDetails"::text FROM "ServiceCase" WHERE "companyId" = '${COMPANY_A}'
        UNION ALL SELECT "summaryRequest"::text FROM "HandoffRecord" WHERE "companyId" = '${COMPANY_A}'
        UNION ALL SELECT "summaryNextStep"::text FROM "HandoffRecord" WHERE "companyId" = '${COMPANY_A}'
        UNION ALL SELECT "reasonCodes"::text FROM "GuardDecisionRecord" WHERE "companyId" = '${COMPANY_A}'
        UNION ALL SELECT "matchCounts"::text FROM "GuardDecisionRecord" WHERE "companyId" = '${COMPANY_A}'
      ) rows
      WHERE rows.value LIKE '%example.invalid%' OR rows.value LIKE '%4111 1111%'`);
    assert.equal(Number(leaked[0]?.count ?? 1), 0);
  } finally {
    await harness.close();
  }
});

test('an ordinary message read survives a claim it cannot publish', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    for (const entity of ['case_message', 'service_case'] as const) {
      await pass(harness, entity);
    }

    // The ordinary read is what a customer or an operator actually gets. A withheld claim and a
    // claim that was never the contract's shape must both be served as the neutral claim; the
    // message, its case link and its status stay readable.
    const messages = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.messages.listForCase(COMPANY_A, CASE_ID),
    );
    assert.equal(messages.length, 5, 'every stored message is served');
    const byId = new Map(messages.map((message) => [message.messageId, message]));
    const withheld = byId.get(MESSAGE_CLAIM_WITHHELD);
    const malformed = byId.get(MESSAGE_CLAIM_MALFORMED);
    assert.ok(withheld !== undefined && 'resolutionClaim' in withheld);
    assert.deepEqual(withheld.resolutionClaim, { kind: 'none' });
    assert.equal(withheld.status, 'delivered');
    assert.ok(malformed !== undefined && 'resolutionClaim' in malformed);
    assert.deepEqual(malformed.resolutionClaim, { kind: 'none' });
    // A claim whose prose was projected is still the claim it was: nothing is neutralized that
    // the contract can read.
    const sanitized = byId.get(MESSAGE_BLOCK);
    assert.ok(sanitized !== undefined && 'resolutionClaim' in sanitized);
    assert.deepEqual(sanitized.resolutionClaim, { kind: 'next_step', summary: 'Call [email]' });

    // The case snapshot is readable too: the withheld details are omitted rather than rendering
    // the whole case unreadable.
    const serviceCase = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.cases.findById(COMPANY_A, CASE_ID),
    );
    assert.ok(serviceCase !== null);
    assert.equal(serviceCase.request.summary, 'Move my booking, reach me at [email]');
    assert.equal(serviceCase.request.details, undefined);
  } finally {
    await harness.close();
  }
});

test('an ordinary audit read withholds the quarantined detail but keeps the event', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    await pass(harness, 'audit_event');
    const events = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.audit.listForCase(COMPANY_A, CASE_ID),
    );
    const event = events.find((row) => row.eventId === EVENT_ID);
    assert.ok(event, 'the append-only event is still served');
    assert.equal(event.kind, 'message_received');
    assert.equal(event.details, undefined, 'the withheld detail is not part of the read');

    // Another company cannot see the quarantine, and its read is unaffected.
    const other = await harness.store.transaction(COMPANY_B, (scope) =>
      scope.audit.listForCase(COMPANY_B, CASE_ID),
    );
    assert.deepEqual(other, []);
  } finally {
    await harness.close();
  }
});

test('prior projection identifiers are projected outward once and paginate stably', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    const first = await projectLegacyIdentifiers(harness.prisma, {
      companyId: COMPANY_A,
      dataset: DATASET,
      before: CUTOVER,
      now: () => NOW,
    });
    // Three prior decisions (two projections sharing one logical request, one preparation field)
    // and the two logical requests they name. The decision this build recorded is not selected.
    assert.equal(first.mapped, 5);
    assert.equal(first.applied, true);

    // A second run is stable: the same stored identifier keeps the same public reference.
    const before = await harness.prisma.legacyIdAlias.findMany({
      where: { companyId: COMPANY_A },
      orderBy: [{ kind: 'asc' }, { storedId: 'asc' }],
    });
    const second = await projectLegacyIdentifiers(harness.prisma, {
      companyId: COMPANY_A,
      dataset: DATASET,
      before: CUTOVER,
      now: () => NOW,
    });
    assert.equal(second.mapped, 0);
    const after = await harness.prisma.legacyIdAlias.findMany({
      where: { companyId: COMPANY_A },
      orderBy: [{ kind: 'asc' }, { storedId: 'asc' }],
    });
    assert.deepEqual(after, before);

    const storedDecisionIds = new Set(
      before.filter((row) => row.kind === 'decision').map((row) => row.storedId),
    );
    const storedLogicalIds = new Set(
      before.filter((row) => row.kind === 'logical_request').map((row) => row.storedId),
    );

    const page = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.decisions.list(COMPANY_A, { stage: 'legacy_projection', limit: 1 }),
    );
    assert.equal(page.decisions.length, 1);
    // The read projection is applied by the service, so exercise it through the same scope.
    const read = await harness.store.transaction(COMPANY_A, async (scope) => {
      const listed = await scope.guard.decisions.list(COMPANY_A, {
        stage: 'legacy_projection',
        limit: 1,
      });
      const aliases = await scope.guard.aliases.publicIds(
        COMPANY_A,
        'decision',
        listed.decisions.map((decision) => decision.decisionId),
      );
      return { listed, aliases };
    });
    const stored = read.listed.decisions[0];
    assert.ok(stored);
    assert.ok(storedDecisionIds.has(stored.decisionId));
    const publicId = read.aliases.get(stored.decisionId);
    assert.ok(publicId);
    assert.notEqual(publicId, stored.decisionId);
    assert.ok(storedLogicalIds.has(stored.logicalRequestId));

    // The reverse lookup is what translates a public cursor back to a position.
    const inward = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.aliases.storedIds(COMPANY_A, 'decision', [publicId]),
    );
    assert.equal(inward.get(publicId), stored.decisionId);
  } finally {
    await harness.close();
  }
});

test('a dry run writes nothing, including aliases, the cursor and the quarantine record', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    for (const entity of ['case_message', 'service_case', 'handoff', 'audit_event'] as const) {
      const progress = await runSanitation(harness.prisma, {
        companyId: COMPANY_A,
        entity,
        dataset: DATASET,
        batchSize: 100,
        leaseOwner: 'run-dry',
        dryRun: true,
        now: () => NOW,
      });
      assert.equal(progress.outcome, 'dry_run');
      assert.ok(progress.scanned >= 1);
    }

    // A dry run decides and counts, and commits nothing at all.
    assert.equal(await harness.prisma.legacySanitationCursor.count(), 0);
    assert.equal(await harness.prisma.legacyContentQuarantine.count(), 0);
    assert.equal(
      await harness.prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_A, actorKind: 'system' },
      }),
      0,
    );
    const message = await harness.prisma.caseMessage.findUniqueOrThrow({
      where: { companyId_messageId: { companyId: COMPANY_A, messageId: MESSAGE_BLOCK } },
    });
    assert.equal(message.text, `Card ${CARD_SENTINEL} was charged`);

    // An alias plan requested with the same dry run is counted, never written.
    const plan = await projectLegacyIdentifiers(harness.prisma, {
      companyId: COMPANY_A,
      dataset: DATASET,
      before: CUTOVER,
      dryRun: true,
      now: () => NOW,
    });
    assert.equal(plan.mapped, 5);
    assert.equal(plan.applied, false);
    assert.equal(await harness.prisma.legacyIdAlias.count(), 0);
  } finally {
    await harness.close();
  }
});

test('a repeat run maps no identifier this build recorded', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    const first = await projectLegacyIdentifiers(harness.prisma, {
      companyId: COMPANY_A,
      dataset: DATASET,
      before: CUTOVER,
      now: () => NOW,
    });
    assert.equal(first.mapped, 5);
    const stored = await harness.prisma.guardDecisionRecord.findMany({
      where: { companyId: COMPANY_A, rulesetRelease: GUARD_RULESET_RELEASE },
      select: { decisionId: true, logicalRequestId: true },
    });
    assert.equal(stored.length, 1, 'the fixture records one current-release decision');

    // A later row recorded by this build is outside the cut-over instant and carries a release no
    // remediation selects, so a repeated run cannot reach it either way.
    const second = await projectLegacyIdentifiers(harness.prisma, {
      companyId: COMPANY_A,
      dataset: DATASET,
      before: new Date('2030-01-01T00:00:00.000Z').toISOString(),
      now: () => NOW,
    });
    assert.equal(second.mapped, 0);
    assert.equal(second.existing, 5);
    const aliased = await harness.prisma.legacyIdAlias.findMany({
      where: { companyId: COMPANY_A },
      select: { storedId: true },
    });
    const aliasedIds = new Set(aliased.map((row) => row.storedId));
    for (const row of stored) {
      assert.equal(aliasedIds.has(row.decisionId), false);
      assert.equal(aliasedIds.has(row.logicalRequestId), false);
    }
  } finally {
    await harness.close();
  }
});

test('the public read serves both prior web stages through their aliases', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    await projectLegacyIdentifiers(harness.prisma, {
      companyId: COMPANY_A,
      dataset: DATASET,
      before: CUTOVER,
      now: () => NOW,
    });

    // The read the API serves, over the real store.
    const service = new GuardDecisionService({
      store: {
        transaction: (companyId, work) =>
          harness.store.transaction(companyId, (scope) => work(scope.guard)),
      },
      clock: { now: () => NOW },
      ids: { next: () => deterministicGuardId('projection-test', [COMPANY_A]) },
    });

    const aliasRows = await harness.prisma.legacyIdAlias.findMany({
      where: { companyId: COMPANY_A },
      select: { kind: true, storedId: true, publicId: true },
    });
    const publicIds = new Set(aliasRows.map((row) => row.publicId));
    const storedIds = new Set(aliasRows.map((row) => row.storedId));

    const projectionPage = await service.readDecisions(COMPANY_A, {
      stage: 'legacy_projection',
      limit: 1,
    });
    assert.equal(projectionPage.decisions.length, 1);
    const first = projectionPage.decisions[0];
    assert.ok(first);
    assert.ok(publicIds.has(first.decisionId), 'the decision is served through its alias');
    assert.equal(storedIds.has(first.decisionId), false);
    assert.equal(storedIds.has(first.logicalRequestId), false);
    assert.ok(projectionPage.nextCursor);
    // The cursor names the public decision too, so a page boundary publishes no stored id.
    const cursorId = projectionPage.nextCursor.slice(projectionPage.nextCursor.lastIndexOf('~') + 1);
    assert.ok(publicIds.has(cursorId));
    assert.equal(storedIds.has(cursorId), false);

    // The chain: page two carries the projected previous link, not a stored identifier.
    const second = await service.readDecisions(COMPANY_A, {
      stage: 'legacy_projection',
      limit: 1,
      cursor: projectionPage.nextCursor,
    });
    const linked = second.decisions[0];
    assert.ok(linked);
    assert.ok(publicIds.has(linked.decisionId));
    assert.equal(linked.previousDecisionId, first.decisionId);

    // The preparation stage is covered too.
    const preparation = await service.readDecisions(COMPANY_A, { stage: 'preparation' });
    const field = preparation.decisions.find((entry) => publicIds.has(entry.decisionId));
    assert.ok(field, 'the preparation stage is served through its alias');
    assert.equal(field.stage, 'preparation');
    assert.equal(storedIds.has(field.logicalRequestId), false);
    // A decision this build recorded is content-free and served as it is.
    const current = preparation.decisions.find((entry) => entry.stage === 'preparation' && !publicIds.has(entry.decisionId));
    assert.ok(current);
    assert.equal(storedIds.has(current.decisionId), false);

    // Nothing served anywhere in these pages is a stored identifier of a prior decision.
    const served = JSON.stringify([projectionPage, second, preparation]);
    for (const storedId of storedIds) {
      assert.equal(served.includes(storedId), false);
    }
  } finally {
    await harness.close();
  }
});

test('a concurrent application update wins and the batch resumes from its position', async () => {
  const harness = await freshHarness();
  const editor = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  const edited = 'Edited by the operator meanwhile.';
  try {
    await seedLegacyRows(harness);

    // Hold the row and change it while the batch is deciding. The batch must not overwrite it.
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = editor.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          `SELECT 1 FROM "CaseMessage"
            WHERE "companyId" = $1::uuid AND "messageId" = $2::uuid
            FOR UPDATE`,
          COMPANY_A,
          MESSAGE_REDACT,
        );
        locked();
        // Let the batch read its slice and reach the write.
        await new Promise((resolve) => setTimeout(resolve, 750));
        await tx.$executeRawUnsafe(
          `UPDATE "CaseMessage" SET "text" = $1
            WHERE "companyId" = $2::uuid AND "messageId" = $3::uuid`,
          edited,
          COMPANY_A,
          MESSAGE_REDACT,
        );
      },
      { timeout: 20_000 },
    );

    await lockHeld;
    const contended = await pass(harness, 'case_message');
    await holder;

    assert.equal(contended.outcome, 'contended');
    assert.equal(contended.sanitized, 0, 'a rolled-back batch reports no progress');
    assert.equal(
      (await harness.prisma.caseMessage.findUniqueOrThrow({
        where: { companyId_messageId: { companyId: COMPANY_A, messageId: MESSAGE_REDACT } },
      })).text,
      edited,
      'the application update is not overwritten',
    );

    // The lease is handed back and the cursor did not move, so the same rows are decided again.
    const cursorRow = await harness.prisma.legacySanitationCursor.findUniqueOrThrow({
      where: { companyId_entity: { companyId: COMPANY_A, entity: 'case_message' } },
    });
    assert.equal(cursorRow.cursor, null);
    assert.equal(cursorRow.leaseOwner, null);

    const resumed = await pass(harness, 'case_message');
    assert.equal(resumed.outcome, 'completed');
    assert.equal(resumed.scanned, 5);
    assert.equal(
      (await harness.prisma.caseMessage.findUniqueOrThrow({
        where: { companyId_messageId: { companyId: COMPANY_A, messageId: MESSAGE_REDACT } },
      })).text,
      edited,
    );
  } finally {
    await editor.$disconnect();
    await harness.close();
  }
});

test('a settings revision activated during a batch rolls it back unchanged', async () => {
  const harness = await freshHarness();
  const publisher = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  try {
    await seedLegacyRows(harness);

    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const held = publisher.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
          COMPANY_A,
        );
        locked();
        await new Promise((resolve) => setTimeout(resolve, 750));
        // Activate the first revision while the batch waits for the company lock.
        await tx.$executeRawUnsafe(
          `INSERT INTO "GuardSettingsRevisionRecord" (
             "companyId", "revision", "contractVersion", "publishedAt", "publishedByKind",
             "previousRevision", "limits", "pii", "detectorRelease", "rulesetRelease"
           ) VALUES ($1::uuid, 1, '1.0', NOW(), 'operator', NULL, '{}'::jsonb, $2::jsonb,
             $3, $4)`,
          COMPANY_A,
          JSON.stringify([{ piiClass: 'email', direction: 'outbound', handling: 'redact' }]),
          GUARD_DETECTOR_RELEASE,
          GUARD_RULESET_RELEASE,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO "GuardSettingsCurrent" ("companyId", "revision", "updatedAt")
           VALUES ($1::uuid, 1, NOW())`,
          COMPANY_A,
        );
      },
      { timeout: 20_000 },
    );

    await lockHeld;
    const moved = await pass(harness, 'case_message');
    await held;

    assert.equal(moved.outcome, 'settings_moved');
    assert.equal(moved.sanitized, 0);
    assert.equal(
      await harness.prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_A, actorKind: 'system' },
      }),
      0,
      'a batch decided under a replaced revision records nothing',
    );
    const message = await harness.prisma.caseMessage.findUniqueOrThrow({
      where: { companyId_messageId: { companyId: COMPANY_A, messageId: MESSAGE_BLOCK } },
    });
    assert.equal(message.text, `Card ${CARD_SENTINEL} was charged`);

    // The position is intact, so a later run decides the rows under the revision now in force.
    const resumed = await pass(harness, 'case_message');
    assert.equal(resumed.outcome, 'completed');
    assert.ok(
      (
        await harness.prisma.guardDecisionRecord.findMany({
          where: { companyId: COMPANY_A, actorKind: 'system' },
          select: { settingsRevision: true },
        })
      ).every((row) => row.settingsRevision === 1),
    );
  } finally {
    await publisher.$disconnect();
    await harness.close();
  }
});

test('the ordinary message and case reads serve only what was stored after the pass', async () => {
  const harness = await freshHarness();
  try {
    await seedLegacyRows(harness);
    for (const entity of ['case_message', 'service_case', 'handoff'] as const) {
      const progress = await pass(harness, entity);
      assert.ok(progress.outcome === 'completed' || progress.outcome === 'already_completed');
    }

    const stored = await harness.prisma.caseMessage.findMany({
      where: { companyId: COMPANY_A, caseId: CASE_ID },
      select: { messageId: true },
      orderBy: { messageId: 'asc' },
    });
    const messages = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.messages.listForCase(COMPANY_A, CASE_ID),
    );
    // Every stored message of the case is served, whatever the pass decided to keep in it: the
    // read is counted against the rows, not against a number that moves with the fixture.
    assert.deepEqual(
      messages.map((message) => message.messageId).sort(),
      stored.map((row) => row.messageId),
    );
    const served = JSON.stringify(messages);
    assert.equal(served.includes(EMAIL_SENTINEL), false);
    assert.equal(served.includes(CARD_SENTINEL), false);
    const readText = (message: (typeof messages)[number]): string =>
      'text' in message ? message.text : message.content.text;
    const blocked = messages.find((message) => message.messageId === MESSAGE_BLOCK);
    assert.ok(blocked);
    assert.equal(readText(blocked), '[withheld]');
    const redacted = messages.find((message) => message.messageId === MESSAGE_REDACT);
    assert.ok(redacted);
    assert.equal(readText(redacted), 'Send the options to [email]');
    // The claims the pass could not publish are served as the neutral claim the contract has,
    // while the row, its status and its case link stay readable.
    const withheldClaim = messages.find((message) => message.messageId === MESSAGE_CLAIM_WITHHELD);
    assert.ok(withheldClaim !== undefined && 'resolutionClaim' in withheldClaim);
    assert.deepEqual(withheldClaim.resolutionClaim, { kind: 'none' });
    assert.equal(withheldClaim.status, 'delivered');
    const malformedClaim = messages.find((message) => message.messageId === MESSAGE_CLAIM_MALFORMED);
    assert.ok(malformedClaim !== undefined && 'resolutionClaim' in malformedClaim);
    assert.deepEqual(malformedClaim.resolutionClaim, { kind: 'none' });

    const serviceCase = await harness.prisma.serviceCase.findUniqueOrThrow({
      where: { companyId_caseId: { companyId: COMPANY_A, caseId: CASE_ID } },
    });
    assert.equal(serviceCase.requestSummary, 'Move my booking, reach me at [email]');
    assert.equal(serviceCase.requestDetails, '[withheld]');
  } finally {
    await harness.close();
  }
});
