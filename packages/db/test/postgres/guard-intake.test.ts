/**
 * PostgreSQL suite: the intake disposition and the parked-dispatch lookup.
 *
 * These are database guarantees, so every case runs against a real migrated database: the single
 * forward DDL that appends the disposition, the typed constraint that binds the disposition to
 * its evidence, the conditional completion that produces exactly one winner, and the outbox read
 * that the operator lookup performs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildGuardDecision, deterministicGuardId } from '@teekirol/guardrails';

import { COMPANY_A, COMPANY_B, freshHarness, type Harness } from '../support/harness.js';
import { legacyWebChatOrigin, openedRequestCase } from '../support/fixtures.js';

const NOW = '2026-03-04T02:15:00.000Z';
const CHANNEL = 'whatsapp' as const;

/** Append the intake decision a checkpoint must cite, then store the checkpoint itself. */
async function seedCheckpoint(
  harness: Harness,
  options: { readonly companyId?: string; readonly deliveryRef?: string; readonly eventId?: string } = {},
): Promise<{ checkpointId: string; decisionId: string; deliveryRef: string }> {
  const companyId = options.companyId ?? COMPANY_A;
  const eventId = options.eventId ?? 'wamid.PG-INTAKE-1';
  const deliveryRef = options.deliveryRef ?? deterministicGuardId('evt', [companyId, CHANNEL, eventId]);
  const logicalRequestId = deterministicGuardId('channel-inbound', [companyId, CHANNEL, 'endpoint', eventId]);
  const decision = buildGuardDecision({
    companyId,
    logicalRequestId,
    evaluationSequence: 1,
    stage: 'intake',
    direction: 'inbound',
    channel: CHANNEL,
    actor: { kind: 'customer' },
    settingsRevision: 0,
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
    occurredAt: NOW,
  });
  const checkpointId = deterministicGuardId('checkpoint', [companyId, deliveryRef]);
  await harness.store.transaction(companyId, async (scope) => {
    await scope.guard.decisions.append(decision);
    await scope.guard.inbox.put({
      checkpointId,
      companyId,
      logicalRequestId,
      channel: CHANNEL,
      deliveryRef,
      settingsRevision: 0,
      decisionId: decision.decisionId,
      fields: { text: 'Move my booking to Friday' },
      bindingDigest: 'digest.pg-intake',
      createdAt: NOW,
    });
  });
  return { checkpointId, decisionId: decision.decisionId, deliveryRef };
}

test('one forward migration creates the outbox status index exactly once', async () => {
  const harness = await freshHarness();
  try {
    const rows = await harness.prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'GuardOutboxIntent'
      ORDER BY indexname
    `;
    const byName = rows.filter((row) => row.indexname === 'GuardOutbox_company_status_idx');
    // The intake migration must not re-create an index the guardrails migration already made: a
    // duplicate CREATE INDEX fails the whole forward DDL with PostgreSQL 42P07.
    assert.equal(byName.length, 1, 'the company/status index exists exactly once');
    // The prefix the scoped operator read needs is the original three-column index, so the intake
    // migration adds none of its own and this is the only definition that exists.
    assert.match(byName[0]?.indexdef ?? '', /\("companyId", status, "createdAt"\)/);
  } finally {
    await harness.close();
  }
});

test('the intake disposition is constrained to its own evidence', async () => {
  const harness = await freshHarness();
  try {
    const { deliveryRef } = await seedCheckpoint(harness);

    // A completed disposition without a completion instant or token is refused by the database,
    // so a reader can never see one side of the transition without the other.
    await assert.rejects(
      async () =>
        harness.prisma.$executeRawUnsafe(
          `UPDATE "GuardInboxCheckpoint" SET "intakeStatus" = 'completed' WHERE "deliveryRef" = $1`,
          deliveryRef,
        ),
      /GuardInboxCheckpoint_intake_disposition_consistent/,
    );

    // A pending disposition that already carries completion evidence is refused as well.
    await assert.rejects(
      async () =>
        harness.prisma.$executeRawUnsafe(
          `UPDATE "GuardInboxCheckpoint"
             SET "completedAt" = $2::timestamptz, "completionToken" = 'token'
           WHERE "deliveryRef" = $1`,
          deliveryRef,
          NOW,
        ),
      /GuardInboxCheckpoint_intake_disposition_consistent/,
    );

    // The consistent transition is accepted.
    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.inbox.complete({
        companyId: COMPANY_A,
        channel: CHANNEL,
        deliveryRef,
        completionToken: 'token.pg-intake',
        completedAt: NOW,
      }),
    );
    assert.equal(completed.kind, 'completed');
  } finally {
    await harness.close();
  }
});

test('two attempts naming the same completion reference produce exactly one winner', async () => {
  const harness = await freshHarness();
  try {
    const { deliveryRef } = await seedCheckpoint(harness);

    // A retry of one delivery names the same downstream reference, so the token both attempts
    // derive is identical. The winner must still be the attempt whose conditional update matched.
    const completion = {
      companyId: COMPANY_A,
      channel: CHANNEL,
      deliveryRef,
      completionToken: 'token.same-reference',
      completedAt: NOW,
    };
    const [left, right] = await Promise.all([
      harness.store.transaction(COMPANY_A, (scope) => scope.guard.inbox.complete(completion)),
      harness.store.transaction(COMPANY_A, (scope) => scope.guard.inbox.complete(completion)),
    ]);

    assert.deepEqual([left.kind, right.kind].sort(), ['already_completed', 'completed']);
    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.inbox.find(COMPANY_A, CHANNEL, deliveryRef),
    );
    assert.equal(stored?.status, 'completed');
    assert.equal(stored?.completedAt, NOW);
  } finally {
    await harness.close();
  }
});

test('a settled dispatch leaves the parked read, and a foreign claim cannot settle it', async () => {
  const harness = await freshHarness();
  try {
    await seedCheckpoint(harness, { eventId: 'wamid.PG-INTAKE-2' });
    const outboxDecision = buildGuardDecision({
      companyId: COMPANY_A,
      logicalRequestId: deterministicGuardId('channel-effect', [COMPANY_A, 'sms', 'endpoint', 'reply-pg-1']),
      evaluationSequence: 1,
      stage: 'preparation',
      direction: 'outbound',
      channel: 'sms',
      actor: { kind: 'automation' },
      settingsRevision: 0,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      occurredAt: NOW,
    });
    const logicalRequestId = outboxDecision.logicalRequestId;
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.guard.decisions.append(outboxDecision);
      await scope.guard.outbox.put({
        intentId: deterministicGuardId('intent', [COMPANY_A, logicalRequestId]),
        companyId: COMPANY_A,
        logicalRequestId,
        channel: 'sms',
        recipient: { channel: 'sms', address: '+61412345678' },
        settingsRevision: 0,
        decisionId: outboxDecision.decisionId,
        fields: { text: 'We moved your booking.' },
        bindingDigest: 'digest.pg-outbox',
        createdAt: NOW,
      });
    });

    const claimToken = '11111111-0000-4000-8000-000000000001';
    const claimed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.claim({
        companyId: COMPANY_A,
        logicalRequestId,
        claimToken,
        claimedAt: NOW,
        leaseExpiresAt: '2026-03-04T02:16:00.000Z',
      }),
    );
    assert.equal(claimed.kind, 'claimed');

    // Only claimed rows are a parked attempt, and only the claim that dispatched may settle.
    const parked = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.list(COMPANY_A, { status: 'claimed', limit: 10 }),
    );
    assert.equal(parked.length, 1);
    assert.equal(parked[0]?.status, 'claimed');

    const foreign = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.settle({
        companyId: COMPANY_A,
        logicalRequestId,
        claimToken: '22222222-0000-4000-8000-000000000002',
        status: 'sent',
      }),
    );
    assert.equal(foreign.kind, 'fenced');

    const settled = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.settle({ companyId: COMPANY_A, logicalRequestId, claimToken, status: 'sent' }),
    );
    assert.equal(settled.kind, 'settled');

    const readBack = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.find(COMPANY_A, logicalRequestId),
    );
    assert.equal(readBack?.status, 'sent');

    // A definitive result is not listed as unknown, and the other tenant cannot see the row.
    const afterSettlement = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.list(COMPANY_A, { status: 'claimed' }),
    );
    assert.equal(afterSettlement.length, 0);
    const otherTenant = await harness.store.transaction(COMPANY_B, (scope) =>
      scope.guard.outbox.list(COMPANY_B, { status: 'claimed' }),
    );
    assert.equal(otherTenant.length, 0);
  } finally {
    await harness.close();
  }
});

test('the stored email route round-trips through the JSON column and stays out of the decision', async () => {
  const harness = await freshHarness();
  try {
    const serviceCase = openedRequestCase();
    // Synthetic routing material: the authorised sender plus the exact reply target and ordered
    // reference chain the transport would render.
    const providerRouting = {
      channel: 'email' as const,
      from: 'support-route-sentinel@acme.example.test',
      inReplyTo: '<route-sentinel-parent@acme.example.test>',
      references: [
        '<route-sentinel-thread-root@acme.example.test>',
        '<route-sentinel-parent@acme.example.test>',
      ],
    };
    const emailText = 'Friday 6 March at 09:00 is available.';
    const decision = buildGuardDecision({
      companyId: COMPANY_A,
      logicalRequestId: deterministicGuardId('channel-effect', [
        COMPANY_A,
        'email',
        'endpoint',
        'reply-pg-email-1',
      ]),
      evaluationSequence: 1,
      stage: 'preparation',
      direction: 'outbound',
      channel: 'email',
      actor: { kind: 'automation' },
      caseId: serviceCase.caseId,
      settingsRevision: 0,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      occurredAt: NOW,
    });
    const logicalRequestId = decision.logicalRequestId;
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(serviceCase, legacyWebChatOrigin());
      await scope.guard.decisions.append(decision);
      await scope.guard.outbox.put({
        intentId: deterministicGuardId('intent', [COMPANY_A, logicalRequestId]),
        companyId: COMPANY_A,
        logicalRequestId,
        channel: 'email',
        recipient: { channel: 'email', address: 'customer@example.test' },
        settingsRevision: 0,
        decisionId: decision.decisionId,
        fields: { text: emailText, providerRouting },
        bindingDigest: 'digest.pg-outbox-email',
        createdAt: NOW,
      });
    });

    // The route is one discriminated email document beside the content, and the read back from
    // PostgreSQL preserves every value, including the reference order.
    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.find(COMPANY_A, logicalRequestId),
    );
    assert.deepEqual(stored?.fields.providerRouting, providerRouting);
    assert.equal(stored?.fields.text, emailText);
    assert.equal(stored?.channel, 'email');

    // The conditional claim hands the same restricted route back with the won row.
    const claimed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.guard.outbox.claim({
        companyId: COMPANY_A,
        logicalRequestId,
        claimToken: '33333333-0000-4000-8000-000000000003',
        claimedAt: NOW,
        leaseExpiresAt: '2026-03-04T02:16:00.000Z',
      }),
    );
    assert.equal(claimed.kind, 'claimed');
    if (claimed.kind !== 'claimed') throw new Error('unreachable: asserted a won claim');
    assert.deepEqual(claimed.intent.fields.providerRouting, providerRouting);
    assert.equal(claimed.intent.status, 'claimed');

    // The decision row is content-free and route-free: no routing value or member is stored in
    // any column of the row the intent cites.
    const rows = await harness.prisma.$queryRaw<{ stored: unknown }[]>`
      SELECT to_jsonb(d) AS stored
      FROM "GuardDecisionRecord" d
      WHERE d."companyId" = ${COMPANY_A}::uuid AND d."decisionId" = ${decision.decisionId}::uuid
    `;
    assert.equal(rows.length, 1);
    const storedDecision = JSON.stringify(rows[0]?.stored);
    for (const restricted of [
      providerRouting.from,
      providerRouting.inReplyTo,
      ...providerRouting.references,
    ]) {
      assert.equal(storedDecision.includes(restricted), false);
    }
    assert.equal(storedDecision.includes('providerRouting'), false);
  } finally {
    await harness.close();
  }
});
