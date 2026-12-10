/**
 * PostgreSQL suite: persistence, contract round-trips and the company boundary.
 *
 * Every test runs against a real database (`TEST_DATABASE_URL`) because the
 * guarantees under test are database guarantees: unique keys, check-free dedupe
 * inserts, conditional updates and composite foreign keys.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Prisma } from '@prisma/client';
import type { Confirmation, InboundMessage } from '@teekirol/shared-types';

import { COMPANY_A, COMPANY_B, errorCode, freshHarness, type Harness } from '../support/harness.js';
import {
  bookingChangeCase,
  bookingChangeConfirmation,
  bookingConfirmedSnapshot,
  nextUuid,
  openedRequestCase,
  operationResultAuditEvent,
  pendingUpdateReply,
  legacyWebChatOrigin,
  webChatInbound,
} from '../support/fixtures.js';

function withDigest(confirmation: Confirmation, digest: string): Confirmation {
  return { ...confirmation, parametersDigest: digest };
}

test('a case stored from the shared snapshot reads back as the same contract documents', async () => {
  const harness: Harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    const operation = snapshot.operations[0]!;

    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
      await scope.cases.recordProposal(snapshot.proposal!);
      await scope.cases.recordDecision(snapshot.decision!);
      await scope.operations.create(operation);
      await scope.audit.append(operationResultAuditEvent());
    });

    const storedCase = await harness.store.readCase(COMPANY_A, snapshot.case.caseId);
    assert.deepEqual(storedCase, snapshot.case);

    const storedProposal = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.proposals.findById(COMPANY_A, snapshot.proposal!.proposalId),
    );
    assert.deepEqual(storedProposal, snapshot.proposal);

    const storedOperation = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.findById(COMPANY_A, operation.operationId),
    );
    assert.deepEqual(storedOperation, operation);

    const byKey = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.findByOperationKey(COMPANY_A, operation.operationKey),
    );
    assert.deepEqual(byKey, operation);

    const events = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.audit.listForCase(COMPANY_A, snapshot.case.caseId),
    );
    assert.deepEqual(events, [operationResultAuditEvent()]);
  } finally {
    await harness.close();
  }
});

test('successful verification advances a newly opened case and preserves later steps on renewal', async () => {
  const harness = await freshHarness();
  try {
    const opened = openedRequestCase();
    const challenge = {
      ...bookingConfirmedSnapshot().verification!,
      status: 'pending' as const,
      attempts: { used: 0, limit: 3 },
      completedAt: undefined,
    };
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(opened, legacyWebChatOrigin());
      await scope.verifications.record(challenge);
    });

    const attempt = { companyId: COMPANY_A, verificationId: challenge.verificationId, expectedStatus: 'pending' as const };
    await harness.store.transaction(COMPANY_A, (scope) => scope.verifications.settle({
      ...attempt, expectedAttemptsUsed: 0, status: 'pending', attemptsUsed: 1, failureReason: 'incorrect_response',
    }));
    assert.deepEqual((await harness.store.readCase(COMPANY_A, opened.caseId))?.lastConfirmedStep, opened.lastConfirmedStep);

    const completedAt = '2026-03-04T02:20:00.000Z';
    await assert.rejects(
      () => harness.store.transaction(COMPANY_A, (scope) => scope.verifications.settle({
        ...attempt, expectedAttemptsUsed: 0, status: 'succeeded', attemptsUsed: 1, completedAt,
      })),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    assert.deepEqual((await harness.store.readCase(COMPANY_A, opened.caseId))?.lastConfirmedStep, opened.lastConfirmedStep);

    await harness.store.transaction(COMPANY_A, (scope) => scope.verifications.settle({
      ...attempt, expectedAttemptsUsed: 1, status: 'succeeded', attemptsUsed: 2, completedAt,
    }));
    const verifiedCase = await harness.store.readCase(COMPANY_A, opened.caseId);
    assert.equal(verifiedCase?.verification.status, 'succeeded');
    assert.deepEqual(verifiedCase?.lastConfirmedStep, {
      stepId: `identity-verified:${challenge.verificationId}`,
      step: 'identity_verified',
      recordedAt: completedAt,
    });

    const optionsPresented = {
      stepId: 'offer-1', step: 'options_presented' as const, recordedAt: '2026-03-04T02:25:00.000Z',
    };
    const renewalId = nextUuid();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.recordConfirmedStep({ companyId: COMPANY_A, caseId: opened.caseId, ...optionsPresented });
      await scope.verifications.record({ ...challenge, verificationId: renewalId, startedAt: optionsPresented.recordedAt });
      await scope.verifications.settle({
        ...attempt, verificationId: renewalId, expectedAttemptsUsed: 0, status: 'succeeded', attemptsUsed: 1,
        completedAt: '2026-03-04T02:30:00.000Z',
      });
    });
    assert.deepEqual((await harness.store.readCase(COMPANY_A, opened.caseId))?.lastConfirmedStep, optionsPresented);
  } finally {
    await harness.close();
  }
});

test('a repeated delivery is deduplicated and appends nothing', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
    });

    const message = webChatInbound();
    const first = await harness.store.transaction(COMPANY_A, (scope) => scope.messages.recordInbound(message));
    assert.deepEqual(first, { kind: 'accepted', messageId: message.messageId });

    const second = await harness.store.transaction(COMPANY_A, (scope) => scope.messages.recordInbound(message));
    assert.equal(second.kind, 'duplicate');
    assert.equal(second.messageId, message.messageId);

    const rows = await harness.prisma.caseMessage.count({ where: { companyId: COMPANY_A } });
    assert.equal(rows, 1, 'a duplicate delivery leaves exactly one message');
    const deliveries = await harness.prisma.inboundDelivery.count({ where: { companyId: COMPANY_A } });
    assert.equal(deliveries, 1);
  } finally {
    await harness.close();
  }
});

test('two adapters delivering the same event at once accept it exactly once', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
    });

    const message = webChatInbound();
    const outcomes = await Promise.allSettled([
      harness.store.transaction(COMPANY_A, (scope) => scope.messages.recordInbound(message)),
      harness.store.transaction(COMPANY_A, (scope) => scope.messages.recordInbound(message)),
    ]);

    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    assert.equal(fulfilled.length, 2, 'both callers get a deterministic outcome, not a driver error');
    const kinds = fulfilled
      .map((outcome) => (outcome as PromiseFulfilledResult<{ kind: string }>).value.kind)
      .sort();
    assert.deepEqual(kinds, ['accepted', 'duplicate']);

    const rows = await harness.prisma.caseMessage.count({ where: { companyId: COMPANY_A } });
    assert.equal(rows, 1);
  } finally {
    await harness.close();
  }
});

test('a receipt without a transcript entry can be completed under its original message id', async () => {
  const harness = await freshHarness();
  try {
    const { caseId: _caseId, ...message } = webChatInbound();
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.deliveries.recordDelivery({
        companyId: COMPANY_A,
        messageId: message.messageId,
        subscription: { ...message.delivery, address: message.from.address },
      }),
    );

    const retry = {
      ...message,
      messageId: nextUuid(),
      delivery: { ...message.delivery, receivedAt: '2026-03-02T12:00:00.000Z' },
    };
    await harness.store.transaction(COMPANY_A, async (scope) => {
      assert.deepEqual(await scope.messages.recordInbound(retry), { kind: 'accepted', messageId: message.messageId });
      const duplicate = await scope.messages.recordInbound(retry);
      assert.equal(duplicate.kind, 'duplicate');
      assert.equal(duplicate.messageId, message.messageId);
      const stored = await scope.messages.findById(COMPANY_A, message.messageId);
      assert.ok(stored !== null && 'delivery' in stored);
      assert.equal(stored.delivery.receivedAt, message.delivery.receivedAt);
    });
  } finally {
    await harness.close();
  }
});

test('an outbound reply with a resolution claim round-trips, and a replay is a no-op', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
    });

    const reply = pendingUpdateReply();
    const stored = await harness.store.transaction(COMPANY_A, (scope) => scope.messages.recordOutbound(reply));
    assert.deepEqual(stored, reply);

    const replayed = await harness.store.transaction(COMPANY_A, (scope) => scope.messages.recordOutbound(reply));
    assert.deepEqual(replayed, reply);

    const transcript = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.messages.listForCase(COMPANY_A, reply.caseId),
    );
    assert.equal(transcript.length, 1);
    assert.deepEqual(transcript[0], reply);
  } finally {
    await harness.close();
  }
});

test('records and lookups stay inside the company boundary', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    const operation = snapshot.operations[0]!;
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
      await scope.cases.recordProposal(snapshot.proposal!);
      await scope.operations.create(operation);
    });

    assert.equal(await harness.store.readCase(COMPANY_B, snapshot.case.caseId), null);
    assert.equal(
      await harness.store.transaction(COMPANY_B, (scope) =>
        scope.operations.findById(COMPANY_B, operation.operationId),
      ),
      null,
    );
    assert.equal(
      await harness.store.transaction(COMPANY_B, (scope) =>
        scope.operations.findByOperationKey(COMPANY_B, operation.operationKey),
      ),
      null,
    );
    assert.equal(
      await harness.store.transaction(COMPANY_B, (scope) =>
        scope.proposals.findById(COMPANY_B, snapshot.proposal!.proposalId),
      ),
      null,
    );
    assert.deepEqual(
      await harness.store.transaction(COMPANY_B, (scope) =>
        scope.audit.listForCase(COMPANY_B, snapshot.case.caseId),
      ),
      [],
    );
    assert.deepEqual(await harness.store.listCases(COMPANY_B), []);

    // The same delivery id is a different delivery for another company.
    const message: InboundMessage = webChatInbound();
    const delivered = await harness.store.transaction(COMPANY_B, (scope) => scope.deliveries.recordDelivery({
      companyId: COMPANY_B,
      messageId: nextUuid(),
      subscription: {
        channel: message.delivery.channel,
        address: message.from.address,
        deliveryId: message.delivery.deliveryId,
        receivedAt: message.delivery.receivedAt,
      },
    }));
    assert.equal(delivered.kind, 'accepted');

    // A write that names another company fails before it can touch a row.
    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_B, async (scope) => {
          await scope.audit.append({ ...operationResultAuditEvent(), companyId: COMPANY_A });
        }),
      (error: unknown) => errorCode(error) === 'company_scope',
    );

    // The database refuses to attach a case child to another company's case.
    await assert.rejects(
      async () =>
        harness.prisma.caseParticipant.create({
          data: {
            participantId: nextUuid(),
            companyId: COMPANY_B,
            caseId: snapshot.case.caseId,
            role: 'customer',
            channel: 'web_chat',
            address: 'chat-session-other-company',
          },
        }),
      (error: unknown) => errorCode(error) === 'P2003',
    );

    const stillOneCase = await harness.prisma.serviceCase.count({ where: { companyId: COMPANY_A } });
    assert.equal(stillOneCase, 1);
  } finally {
    await harness.close();
  }
});

test('one logical operation key per company, even for a new operation id', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    const operation = snapshot.operations[0]!;
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
      await scope.cases.recordProposal(snapshot.proposal!);
      await scope.operations.create(operation);
    });

    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.operations.create({
            ...operation,
            operationId: nextUuid(),
            status: 'pending',
            statusDetail: 'awaiting_dispatch',
            attempts: [],
          }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    assert.equal(await harness.prisma.operation.count({ where: { companyId: COMPANY_A } }), 1);
  } finally {
    await harness.close();
  }
});

test('a confirmation is bound to the proposal parameters it was shown', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
      await scope.cases.recordProposal({ ...snapshot.proposal!, confirmation: undefined, status: 'awaiting_confirmation' });
    });

    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.cases.recordConfirmation(withDigest(bookingChangeConfirmation(), `sha256:${'0'.repeat(64)}`)),
        ),
      (error: unknown) => errorCode(error) === 'contract_violation',
    );

    const confirmed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.cases.recordConfirmation(bookingChangeConfirmation()),
    );
    assert.equal(confirmed.confirmationId, bookingChangeConfirmation().confirmationId);

    const proposal = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.proposals.findById(COMPANY_A, snapshot.proposal!.proposalId),
    );
    assert.equal(proposal?.status, 'confirmed');
    assert.deepEqual(proposal?.confirmation, bookingChangeConfirmation());
  } finally {
    await harness.close();
  }
});

test('replaced and rejected proposals stay invalid when the same terms are offered again', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    const original = { ...snapshot.proposal!, confirmation: undefined, status: 'awaiting_confirmation' as const };
    const replacement = { ...original, proposalId: nextUuid() };
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.cases.recordProposal(original);
      await scope.cases.recordProposal(replacement);
      assert.equal((await scope.cases.recordProposal(original)).status, 'superseded');
      assert.equal((await scope.cases.recordProposal({ ...replacement, status: 'rejected' })).status, 'rejected');
    });

    const fresh = { ...original, proposalId: nextUuid(), proposedAt: '2026-03-04T03:00:00.000Z' };
    await harness.store.transaction(COMPANY_A, (scope) => scope.cases.recordProposal(fresh));

    const confirmation = bookingChangeConfirmation();
    for (const stale of [original, replacement]) {
      await assert.rejects(
        () => harness.store.transaction(COMPANY_A, (scope) => scope.cases.recordConfirmation({
          ...confirmation, proposalId: stale.proposalId,
        })),
        (error: unknown) => errorCode(error) === 'conflict',
      );
    }
    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.cases.recordConfirmation({ ...confirmation, proposalId: fresh.proposalId }));
    assert.equal(stored.proposalId, fresh.proposalId);
    assert.equal(await harness.prisma.confirmationRecord.count({ where: { companyId: COMPANY_A } }), 1);
  } finally {
    await harness.close();
  }
});

test('legacy proposals with tied timestamps resolve to the last proposal ID', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    const olderId = '10000000-0000-4000-8000-000000000001';
    const newerId = '10000000-0000-4000-8000-000000000002';
    const original = { ...snapshot.proposal!, proposalId: olderId, confirmation: undefined, status: 'awaiting_confirmation' as const };
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.cases.recordProposal(original);
    });
    const stored = await harness.prisma.actionProposalRecord.findUniqueOrThrow({ where: { proposalId: olderId } });
    await harness.prisma.actionProposalRecord.create({
      data: { ...stored, proposalId: newerId, parameters: stored.parameters as Prisma.InputJsonValue },
    });

    await assert.rejects(
      () => harness.store.transaction(COMPANY_A, (scope) => scope.cases.recordConfirmation({
        ...bookingChangeConfirmation(), proposalId: olderId,
      })),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.recordProposal({ ...original, proposalId: newerId, status: 'rejected' });
      assert.equal((await scope.proposals.findById(COMPANY_A, olderId))?.status, 'superseded');
    });
  } finally {
    await harness.close();
  }
});

test('a stale confirmation waits for a concurrent withdrawal and cannot restore it', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    const proposal = { ...snapshot.proposal!, confirmation: undefined, status: 'awaiting_confirmation' as const };
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.cases.recordProposal(proposal);
    });

    let notifyWithdrawal!: () => void;
    const withdrawalWritten = new Promise<void>((resolve) => { notifyWithdrawal = resolve; });
    let allowCommit!: () => void;
    const waitToCommit = new Promise<void>((resolve) => { allowCommit = resolve; });
    const withdraw = harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.recordProposal({ ...proposal, status: 'rejected' });
      notifyWithdrawal();
      await waitToCommit;
    });

    await Promise.race([withdraw, withdrawalWritten]);
    const staleAttempt = assert.rejects(
      () => harness.store.transaction(COMPANY_A, (scope) => {
        const confirmation = scope.cases.recordConfirmation(bookingChangeConfirmation());
        allowCommit();
        return confirmation;
      }),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    await Promise.all([withdraw, staleAttempt]);
    assert.equal(await harness.prisma.confirmationRecord.count({ where: { companyId: COMPANY_A } }), 0);
  } finally {
    await harness.close();
  }
});

test('two channels confirming at once produce one confirmation', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
      await scope.cases.recordProposal({ ...snapshot.proposal!, confirmation: undefined, status: 'awaiting_confirmation' });
    });

    const base = bookingChangeConfirmation();
    const first = { ...base, confirmationId: nextUuid(), channel: 'voice' as const };
    const second = { ...base, confirmationId: nextUuid(), channel: 'web_chat' as const };

    const [firstStored, secondStored] = await Promise.all([
      harness.store.transaction(COMPANY_A, (scope) => scope.cases.recordConfirmation(first)),
      harness.store.transaction(COMPANY_A, (scope) => scope.cases.recordConfirmation(second)),
    ]);

    assert.equal(
      firstStored.confirmationId,
      secondStored.confirmationId,
      'both confirmations resolve to the stored record',
    );

    const rows = await harness.prisma.confirmationRecord.findMany({
      where: { companyId: COMPANY_A },
      select: { confirmationId: true },
    });
    assert.equal(rows.length, 1, 'only one confirmation authorisation exists');
    assert.equal(rows[0].confirmationId, firstStored.confirmationId);
  } finally {
    await harness.close();
  }
});

test('a channel is linked only through a succeeded, unexpired verification of that case', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert({ ...bookingChangeCase(), linkedChannels: [] }, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
    });

    const linked = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.cases.linkChannel({
        companyId: COMPANY_A,
        caseId: snapshot.case.caseId,
        channelAddress: { channel: 'sms', address: '+61412345678' },
        verificationId: snapshot.verification!.verificationId,
        linkedAt: '2026-03-04T02:30:00.000Z',
      }),
    );
    assert.ok(linked.linkedChannels.some((channel) => channel.channelAddress.channel === 'sms'));

    // Linking again is idempotent rather than a second row.
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.cases.linkChannel({
        companyId: COMPANY_A,
        caseId: snapshot.case.caseId,
        channelAddress: { channel: 'sms', address: '+61412345678' },
        verificationId: snapshot.verification!.verificationId,
        linkedAt: '2026-03-04T02:31:00.000Z',
      }),
    );
    assert.equal(
      await harness.prisma.caseLinkedChannel.count({ where: { companyId: COMPANY_A, channel: 'sms' } }),
      1,
    );

    // After the verification expires, the same channel cannot be linked.
    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.cases.linkChannel({
            companyId: COMPANY_A,
            caseId: snapshot.case.caseId,
            channelAddress: { channel: 'whatsapp', address: '+61412345678' },
            verificationId: snapshot.verification!.verificationId,
            linkedAt: '2026-03-04T04:00:00.000Z',
          }),
        ),
      (error: unknown) => errorCode(error) === 'contract_violation',
    );

    // A verification held for a different case cannot link this one.
    const otherVerification = {
      ...snapshot.verification!,
      verificationId: nextUuid(),
      caseId: undefined,
    };
    await harness.store.transaction(COMPANY_A, (scope) => scope.verifications.record(otherVerification));
    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.cases.linkChannel({
            companyId: COMPANY_A,
            caseId: snapshot.case.caseId,
            channelAddress: { channel: 'email', address: 'sam@example.com' },
            verificationId: otherVerification.verificationId,
            linkedAt: '2026-03-04T02:32:00.000Z',
          }),
        ),
      (error: unknown) => errorCode(error) === 'contract_violation',
    );
  } finally {
    await harness.close();
  }
});

test('audit events append once and list in order inside the company', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = bookingConfirmedSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
    });

    const event = operationResultAuditEvent();
    const later = {
      ...event,
      eventId: nextUuid(),
      occurredAt: '2026-03-04T02:25:00.000Z',
      kind: 'handoff_started' as const,
    };
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.audit.append(later);
      await scope.audit.append(event);
      await scope.audit.append(event);
    });

    const events = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.audit.listForCase(COMPANY_A, event.caseId),
    );
    assert.deepEqual(
      events.map((stored) => stored.eventId),
      [event.eventId, later.eventId],
    );
  } finally {
    await harness.close();
  }
});

test('the case queue filter is company-scoped and ordered by activity', async () => {
  const harness = await freshHarness();
  try {
    await harness.store.transaction(COMPANY_A, async (scope) => {
      const snapshot = bookingConfirmedSnapshot();
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
    });

    const template = bookingChangeCase();
    const open = {
      ...template,
      caseId: nextUuid(),
      participants: template.participants.map((participant) => ({
        ...participant,
        participantId: nextUuid(),
      })),
      linkedChannels: [],
    };
    await harness.store.transaction(COMPANY_A, (scope) => scope.cases.insert(open, legacyWebChatOrigin()));

    const all = await harness.store.listCases(COMPANY_A);
    assert.equal(all.length, 2);
    const awaiting = await harness.store.listCases(COMPANY_A, { status: 'awaiting_backend' });
    assert.deepEqual(awaiting.map((stored) => stored.caseId), [open.caseId]);
    assert.deepEqual(await harness.store.listCases(COMPANY_B), []);
  } finally {
    await harness.close();
  }
});
