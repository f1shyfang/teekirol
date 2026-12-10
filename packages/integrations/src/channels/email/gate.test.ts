import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FIXTURE_CASE_ID,
  FIXTURE_COMPANY_ID,
  FIXTURE_INBOUND_BOOKING_CHANGE,
  FIXTURE_MAILBOX,
  FIXTURE_OTHER_MAILBOX,
  FIXTURE_NOW,
  createFixtureAdapter,
  outboundReply,
} from './fixtures.js';
import type { EmailInboundResult, EmailOutboundResult } from './ports.js';
import { FixtureGuardFault, createFixtureChannelGuard } from '../../testing/guard.js';
import { createInMemoryIntakeConsumer } from '../../testing/intake.js';

/**
 * The platform guard at the email adapter's two public surfaces.
 *
 * Every case drives the normal entry points — `receive` with a signed callback, `send` with an
 * outbound contract message — and inspects what the adapter, the delivery ledger, the send
 * port and the decision ledger actually hold. Sentinels are unique strings, so a leak into a
 * decision, a refusal, a dispatch or a checkpoint is detectable.
 */

const EMAIL_SENTINEL = 'sentinel.person@reserved-sentinel.example';
const PHONE_SENTINEL = '+61412340001';
const CARD_SENTINEL = '4111 1111 1111 1111';
const REFUSAL_SENTINEL = 'REF-SENTINEL-9931';

function accepted(result: EmailInboundResult): Extract<EmailInboundResult, { kind: 'accepted' }> {
  if (result.kind !== 'accepted') assert.fail(`expected an accepted callback, got ${result.kind}`);
  return result;
}

function sent(result: EmailOutboundResult): Extract<EmailOutboundResult, { kind: 'sent' }> {
  if (result.kind !== 'sent') assert.fail(`expected a sent message, got ${result.kind}`);
  return result;
}

function decisionDump(guard: ReturnType<typeof createFixtureChannelGuard>): string {
  return JSON.stringify({ decisions: guard.decisions(), checkpoints: guard.checkpoints(), intents: guard.intents() });
}

test('an inbound address is redacted before the ledger and the message carry it', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: `Please reply to ${EMAIL_SENTINEL} about the move.`,
  });

  const result = accepted(await bundle.adapter.receive(callback));

  assert.equal(result.message.text.includes(EMAIL_SENTINEL), false);
  assert.match(result.message.text, /\[email\]/);
  assert.equal(bundle.deliveryRepository.size, 1);
  assert.equal(bundle.guard.checkpoints().length, 1);
  assert.equal(bundle.guard.checkpoints()[0]?.fields.text.includes(EMAIL_SENTINEL), false);
  assert.equal(decisionDump(bundle.guard).includes(EMAIL_SENTINEL), false);
  const [decision] = bundle.guard.decisions();
  assert.equal(decision?.outcome, 'redact');
  assert.deepEqual(decision?.reasonCodes, ['pii_email']);
  assert.equal(decision?.channel, 'email');
  assert.equal(decision?.direction, 'inbound');
});

test('a verification secret blocks the whole delivery and leaves no payload behind', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: `My card is ${CARD_SENTINEL} and the code is 482913.`,
  });

  const result = await bundle.adapter.receive(callback);

  assert.equal(result.kind, 'guard_refused');
  if (result.kind !== 'guard_refused') return;
  assert.equal(result.code, 'payment_credential');
  assert.equal(bundle.deliveryRepository.size, 0);
  assert.equal(bundle.guard.checkpoints().length, 0);
  const dump = decisionDump(bundle.guard);
  assert.equal(dump.includes(CARD_SENTINEL), false);
  assert.equal(dump.includes('482913'), false);
});

test('the whole decoded subject is decided, including a subject the contract would truncate', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    subject: `${'Move my booking '.repeat(14)}${EMAIL_SENTINEL}`,
  });

  const result = await bundle.adapter.receive(callback);

  assert.equal(result.kind, 'guard_refused');
  if (result.kind !== 'guard_refused') return;
  assert.equal(result.code, 'subject_too_large');
  assert.equal(bundle.deliveryRepository.size, 0);
});

test('a quoted address deep in the body is still decided before truncation', async () => {
  const bundle = createFixtureAdapter();
  const quoted = `${'I need to move my booking to Friday. '.repeat(240)}> Contact ${EMAIL_SENTINEL} for details.`;
  const callback = await bundle.provider.createCallback({ ...FIXTURE_INBOUND_BOOKING_CHANGE, text: quoted });

  const result = await bundle.adapter.receive(callback);

  // The quoted tail sits past the contract ceiling, so a lossy adapter would have sent it on.
  assert.equal(result.kind, 'guard_refused');
  if (result.kind !== 'guard_refused') return;
  assert.equal(result.code, 'body_too_large');
});

test('a tighter tenant subject limit wins over the code ceiling', async () => {
  const guard = createFixtureChannelGuard();
  guard.store.seedRevision({
    contractVersion: '1.0',
    companyId: FIXTURE_COMPANY_ID,
    revision: 1,
    publishedAt: FIXTURE_NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { emailSubjectCodeUnits: 12 },
    pii: [
      { direction: 'inbound', piiClass: 'email', handling: 'redact' },
      { direction: 'inbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'inbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'inbound', piiClass: 'person_name', handling: 'redact' },
      { direction: 'outbound', piiClass: 'email', handling: 'redact' },
      { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
    ],
    detectorRelease: 'detectors.v1',
  });
  const bundle = createFixtureAdapter({ guard });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  const result = await bundle.adapter.receive(callback);

  assert.equal(result.kind, 'guard_refused');
  if (result.kind !== 'guard_refused') return;
  assert.equal(result.code, 'subject_too_large');
  assert.equal(bundle.guard.decisions()[0]?.settingsRevision, 1);
  assert.equal(bundle.guard.decisions()[0]?.ruleUnit?.ceiling, 12);
});

test('two tenants keep separate decisions and checkpoints for the same provider id', async () => {
  const bundle = createFixtureAdapter();
  const first = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: `Move my booking, contact ${EMAIL_SENTINEL}`,
  });
  const second = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    recipient: FIXTURE_OTHER_MAILBOX.address,
    text: `Move my booking, contact ${PHONE_SENTINEL}`,
  });

  accepted(await bundle.adapter.receive(first));
  accepted(await bundle.adapter.receive(second));

  const decisions = bundle.guard.decisions();
  assert.equal(decisions.length, 2);
  assert.deepEqual(
    [...new Set(decisions.map((decision) => decision.companyId))].sort(),
    [FIXTURE_COMPANY_ID, FIXTURE_OTHER_MAILBOX.companyId].sort(),
  );
  assert.equal(bundle.guard.checkpoints().length, 2);
  assert.notEqual(
    bundle.guard.checkpoints()[0]?.logicalRequestId,
    bundle.guard.checkpoints()[1]?.logicalRequestId,
  );
});

test('a duplicate callback reuses the checkpoint and does not decide twice', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  accepted(await bundle.adapter.receive(callback));
  const again = await bundle.adapter.receive(callback);

  assert.equal(again.kind, 'duplicate');
  assert.equal(bundle.guard.decisions().length, 1);
  assert.equal(bundle.guard.checkpoints().length, 1);
});

test('a concurrent duplicate delivery yields one accepted callback and one duplicate', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  const [left, right] = await Promise.all([bundle.adapter.receive(callback), bundle.adapter.receive(callback)]);

  const kinds = [left.kind, right.kind].sort();
  assert.deepEqual(kinds, ['accepted', 'duplicate']);
  assert.equal(bundle.guard.checkpoints().length, 1);
});

test('a conflicting reuse of one delivery is a block, and the original stands', async () => {
  const bundle = createFixtureAdapter();
  const first = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: 'Move my booking to Friday please.',
  });
  const second = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: 'Something else entirely.',
  });

  accepted(await bundle.adapter.receive(first));
  const conflicted = await bundle.adapter.receive(second);

  assert.equal(conflicted.kind, 'guard_refused');
  if (conflicted.kind !== 'guard_refused') return;
  assert.equal(conflicted.code, 'replay_conflict');
  const decisions = bundle.guard.decisions();
  assert.equal(decisions.length, 2);
  assert.equal(decisions[0]?.outcome, 'allow');
  assert.equal(decisions[1]?.outcome, 'block');
  assert.equal(decisions[1]?.previousDecisionId, decisions[0]?.decisionId);
});

test('an unavailable guard is a retryable failure, not an acknowledgement', async () => {
  const guard = createFixtureChannelGuard();
  const bundle = createFixtureAdapter({ guard });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
  guard.faults.fail(new Error('the decision ledger is down'));

  const result = await bundle.adapter.receive(callback);

  assert.equal(result.kind, 'guard_unavailable');
  assert.equal(bundle.deliveryRepository.size, 0);
  assert.equal(bundle.guard.decisions().length, 0);
});

test('an adapter without a guard fails closed without acknowledging the delivery', async () => {
  const bundle = createFixtureAdapter({ withoutGuard: true });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  // Nothing decided this callback and nothing was checkpointed, so there is no durable refusal
  // to acknowledge: the intake answers with a retryable failure and the provider resends.
  const received = await bundle.adapter.receive(callback);
  assert.equal(received.kind, 'guard_unavailable');
  assert.equal(bundle.deliveryRepository.size, 0);

  const dispatched = await bundle.adapter.send({ message: outboundReply(), caseOriginChannel: 'email', from: FIXTURE_MAILBOX });
  assert.equal(dispatched.kind, 'withheld');
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('an outbound failure detail does not echo the submitted body', async () => {
  const bundle = createFixtureAdapter();
  const result = await bundle.adapter.send({
    message: outboundReply({ content: { kind: 'text', text: `Send ${CARD_SENTINEL} now` } }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
  });

  assert.equal(result.kind, 'withheld');
  if (result.kind !== 'withheld') return;
  assert.equal(result.code, 'payment_credential');
  assert.equal(JSON.stringify(result).includes(CARD_SENTINEL), false);
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('the exact thread-derived subject and body are what the transport receives', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply({
    content: { kind: 'text', text: `Friday 6 March at 09:00 is available, or call ${PHONE_SENTINEL}.` },
  });

  const result = sent(
    await bundle.adapter.send({ message, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }),
  );

  assert.equal(result.threading.mode, 'new_thread');
  const [dispatch] = bundle.deliveries.dispatches;
  assert.ok(dispatch);
  assert.equal(dispatch.text.includes(PHONE_SENTINEL), false);
  assert.match(dispatch.text, /\[phone\]/);
  // The subject that went out is the subject the decision admitted, prefix included.
  const outboundDecision = bundle.guard.decisions().find((decision) => decision.direction === 'outbound');
  assert.equal(outboundDecision?.outcome, 'redact');
  assert.equal(outboundDecision?.stage, 'preparation');
  // One dispatch attempt was claimed with the intent before the port was called, and the
  // provider's definitive answer is settled against that claim, so it is no longer parked.
  assert.equal(bundle.guard.intents().length, 1);
  assert.equal(bundle.guard.intents()[0]?.status, 'sent');
  assert.equal(decisionDump(bundle.guard).includes(PHONE_SENTINEL), false);
});

test('an outbound reply whose subject carries a secret is withheld before the port', async () => {
  const bundle = createFixtureAdapter();
  const result = await bundle.adapter.send({
    message: outboundReply({ content: { kind: 'text', text: 'Your booking is moved.' } }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
    subject: `Reference ${CARD_SENTINEL} ${REFUSAL_SENTINEL}`,
  });

  assert.equal(result.kind, 'withheld');
  if (result.kind !== 'withheld') return;
  assert.equal(result.code, 'payment_credential');
  assert.equal(bundle.deliveries.dispatches.length, 0);
  assert.equal(bundle.guard.intents().length, 0);
  assert.equal(decisionDump(bundle.guard).includes(REFUSAL_SENTINEL), false);
});

test('a supplied subject is measured as it was written, before the header projection', async () => {
  const bundle = createFixtureAdapter();
  // Collapsing the whitespace and trimming would leave fourteen units; the candidate the caller
  // supplied is far past the ceiling, and the whole reply is refused rather than sent shorter.
  const padded = `${' '.repeat(400)}Move my booking to Friday`;

  const result = await bundle.adapter.send({
    message: outboundReply({ content: { kind: 'text', text: 'Your booking is moved.' } }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
    subject: padded,
  });

  assert.equal(result.kind, 'withheld');
  if (result.kind !== 'withheld') return;
  assert.equal(result.code, 'subject_too_large');
  const [decision] = bundle.guard.decisions();
  assert.equal(decision?.outcome, 'block');
  assert.equal(decision?.ruleUnit?.checked, padded.length);
  // Nothing reached the provider and no dispatch attempt was claimed.
  assert.equal(bundle.deliveries.dispatches.length, 0);
  assert.equal(bundle.guard.intents().length, 0);
});

test('a rendered reply subject is measured with its prefix, so a cut header is never admitted', async () => {
  const bundle = createFixtureAdapter();
  // A first message whose own subject just fits: 177 units, no reply prefix yet.
  const longSubject = 'B'.repeat(177);
  const first = await bundle.adapter.send({
    message: outboundReply({ content: { kind: 'text', text: 'Your booking is moved.' } }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
    subject: longSubject,
  });
  assert.equal(first.kind, 'sent');
  const [sentMessage] = bundle.channel.threads.listForCase(FIXTURE_COMPANY_ID, FIXTURE_CASE_ID);
  assert.ok(sentMessage !== undefined);
  assert.equal(sentMessage.subject.length, 177);

  // The reply renders `Re: ` in front of the same subject, which is 181 units: over the ceiling
  // even though the base it is built from fits, so the reply is refused instead of truncated.
  const reply = await bundle.adapter.send({
    message: outboundReply({
      inReplyToMessageId: sentMessage.messageId,
      content: { kind: 'text', text: 'Friday 6 March at 09:00 is available.' },
    }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
  });
  assert.equal(reply.kind, 'withheld');
  if (reply.kind !== 'withheld') return;
  assert.equal(reply.code, 'subject_too_large');
  const refusal = bundle.guard.decisions().find((decision) => decision.outcome === 'block');
  assert.equal(refusal?.ruleUnit?.checked, 181);
  // Only the first message reached the provider.
  assert.equal(bundle.deliveries.dispatches.length, 1);
});

test('a tighter tenant subject limit refuses an outbound reply before the port', async () => {
  const guard = createFixtureChannelGuard();
  guard.store.seedRevision({
    contractVersion: '1.0',
    companyId: FIXTURE_COMPANY_ID,
    revision: 1,
    publishedAt: FIXTURE_NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { emailSubjectCodeUnits: 20 },
    pii: [
      { direction: 'inbound', piiClass: 'email', handling: 'redact' },
      { direction: 'inbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'inbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'inbound', piiClass: 'person_name', handling: 'redact' },
      { direction: 'outbound', piiClass: 'email', handling: 'redact' },
      { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
    ],
    detectorRelease: 'detectors.v1',
  });
  const bundle = createFixtureAdapter({ guard });

  const result = await bundle.adapter.send({
    message: outboundReply({ content: { kind: 'text', text: 'Your booking is moved.' } }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
    subject: 'Re: Move my booking to Friday',
  });

  assert.equal(result.kind, 'withheld');
  if (result.kind !== 'withheld') return;
  assert.equal(result.code, 'subject_too_large');
  const [decision] = bundle.guard.decisions();
  assert.equal(decision?.settingsRevision, 1);
  assert.equal(decision?.ruleUnit?.ceiling, 20);
  assert.equal(bundle.deliveries.dispatches.length, 0);
  assert.equal(bundle.guard.intents().length, 0);
});

test('the port receives the destination and body the claim stored', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply({
    content: { kind: 'text', text: `Move confirmed. Reply to ${EMAIL_SENTINEL} if needed.` },
  });

  const result = sent(await bundle.adapter.send({ message, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }));

  assert.equal(result.kind, 'sent');
  const [dispatch] = bundle.deliveries.dispatches;
  assert.ok(dispatch);
  // The claimed recipient is the normalised destination this decision was bound to.
  assert.equal(dispatch.to, message.to.address);
  assert.equal(dispatch.text, 'Move confirmed. Reply to [email] if needed.');
  const [intent] = bundle.guard.intents();
  assert.ok(intent);
  assert.deepEqual(intent.recipient, { channel: 'email', address: message.to.address });
  assert.equal(intent.fields.text, dispatch.text);
});

test('a retry that redirects an already-sent message id is a linked refusal', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();
  const command = { message, caseOriginChannel: 'email' as const, from: FIXTURE_MAILBOX };

  sent(await bundle.adapter.send(command));
  const firstOutbound = bundle.guard
    .decisions()
    .find((decision) => decision.direction === 'outbound' && decision.stage === 'preparation');
  assert.ok(firstOutbound);

  // The same message id, now addressed somewhere else. The sent ledger already holds the id,
  // so this is exactly the retry that must not be answered with the recorded send.
  const redirected = await bundle.adapter.send({
    message: outboundReply({ messageId: message.messageId, to: { channel: 'email', address: 'elsewhere@example.test' } }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
  });

  assert.equal(redirected.kind, 'withheld');
  if (redirected.kind !== 'withheld') return;
  assert.equal(redirected.code, 'replay_conflict');
  assert.equal(bundle.deliveries.dispatches.length, 1);
  assert.equal(bundle.channel.threads.listForCase(message.companyId, message.caseId).length, 1);

  // The refusal is durable, linked to the decision it contradicts, and carries no address.
  const refusal = bundle.guard
    .decisions()
    .find((decision) => decision.outcome === 'block' && decision.stage === 'preparation');
  assert.ok(refusal);
  assert.equal(refusal.previousDecisionId, firstOutbound.decisionId);
  assert.equal(refusal.winningRule, 'replay_conflict');
  assert.equal(JSON.stringify(refusal).includes('elsewhere@example.test'), false);
});

test('an unchanged retry of a sent message still returns the recorded send', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();
  const command = { message, caseOriginChannel: 'email' as const, from: FIXTURE_MAILBOX };

  const first = sent(await bundle.adapter.send(command));
  const retry = await bundle.adapter.send(command);

  assert.equal(retry.kind, 'duplicate');
  if (retry.kind !== 'duplicate') return;
  assert.equal(retry.providerMessageId, first.providerMessageId);
  assert.equal(bundle.deliveries.dispatches.length, 1);
  assert.equal(bundle.guard.intents().length, 1);
  assert.equal(bundle.guard.decisions().filter((decision) => decision.outcome === 'block').length, 0);
});

test('a downstream fault leaves the intake pending and the retry hands the message on once', async () => {
  // Recording a delivery is not delivering it. The consumer is down, so nothing downstream holds
  // the message and the intake must not be recorded as finished; the provider retries and the
  // second attempt resumes the pending checkpoint instead of answering a bare duplicate.
  const consumer = createInMemoryIntakeConsumer();
  consumer.failNext(new Error('the case store is down'), 1);
  const bundle = createFixtureAdapter({ consumer });
  const envelope = {
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<CAF1a2b3c4d5e702@mail.example.test>',
  };

  const first = await bundle.adapter.receive(await bundle.provider.createCallback(envelope));
  assert.equal(first.kind, 'guard_unavailable');
  // The delivery and its decision are durable; the message is not, so the checkpoint is pending.
  assert.equal(bundle.deliveryRepository.size, 1);
  assert.equal(bundle.guard.decisions().length, 1);
  assert.deepEqual(
    bundle.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['pending'],
  );
  assert.equal(consumer.messages.length, 0);

  const retry = accepted(
    await bundle.adapter.receive(
      await bundle.provider.createCallback(envelope, {
        signedAtSeconds: Math.floor(Date.parse(FIXTURE_NOW) / 1000) + 1,
      }),
    ),
  );
  assert.equal(retry.resumed, true);
  const [record] = bundle.deliveryRepository.records;
  assert.equal(retry.message.messageId, record?.messageId);
  assert.deepEqual(consumer.messages.map((message) => message.messageId), [record?.messageId]);
  assert.deepEqual(
    bundle.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['completed'],
  );
  // The delivery is claimed once and the intake is decided once.
  assert.equal(bundle.deliveryRepository.size, 1);
  assert.equal(bundle.guard.decisions().length, 1);
});

test('a crash between the consumer commit and the completion re-commits the same identity', async () => {
  // The consumer committed and recording the completion failed, so the retry runs the item again
  // under the identity the checkpoint recorded. The consumer answers "already committed", so the
  // downstream message is written once.
  const faults = new FixtureGuardFault();
  // The intake decision is the first guard transaction; the completion is the one that fails.
  faults.failAfter(1, new Error('the decision ledger is down'));
  const guard = createFixtureChannelGuard({ now: () => FIXTURE_NOW, faults });
  const consumer = createInMemoryIntakeConsumer();
  const bundle = createFixtureAdapter({ guard, consumer });
  const envelope = {
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<CAF1a2b3c4d5e703@mail.example.test>',
  };

  const first = await bundle.adapter.receive(await bundle.provider.createCallback(envelope));
  assert.equal(first.kind, 'guard_unavailable');
  assert.equal(consumer.messages.length, 1);
  assert.deepEqual(
    bundle.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['pending'],
  );
  faults.clear();

  const retry = accepted(
    await bundle.adapter.receive(
      await bundle.provider.createCallback(envelope, {
        signedAtSeconds: Math.floor(Date.parse(FIXTURE_NOW) / 1000) + 1,
      }),
    ),
  );
  const [record] = bundle.deliveryRepository.records;
  assert.equal(retry.message.messageId, record?.messageId);
  // Two commit calls, one stored message.
  assert.equal(consumer.commitCount(record?.messageId ?? ''), 2);
  assert.deepEqual(consumer.messages.map((message) => message.messageId), [record?.messageId]);
  assert.deepEqual(
    bundle.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['completed'],
  );
});

test('without a consumer the intake stays pending and the retry returns the admitted message', async () => {
  // Nothing is composed to hand the message on, so nothing is recorded as finished: the checkpoint
  // keeps the item and the repeat callback returns it rather than a duplicate with no message.
  const bundle = createFixtureAdapter({ withoutConsumer: true });
  const envelope = {
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<CAF1a2b3c4d5e704@mail.example.test>',
  };

  const first = accepted(await bundle.adapter.receive(await bundle.provider.createCallback(envelope)));
  assert.equal(first.resumed, undefined);
  assert.deepEqual(
    bundle.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['pending'],
  );

  const retry = accepted(
    await bundle.adapter.receive(
      await bundle.provider.createCallback(envelope, {
        signedAtSeconds: Math.floor(Date.parse(FIXTURE_NOW) / 1000) + 1,
      }),
    ),
  );
  assert.equal(retry.resumed, true);
  assert.equal(retry.message.messageId, first.message.messageId);
  assert.equal(bundle.deliveryRepository.size, 1);
  assert.equal(bundle.guard.decisions().length, 1);
});

test('a delivery with a reference but no reply target keeps that distinction', async () => {
  const bundle = createFixtureAdapter();
  // The ordinary case: the customer's provider names one reference this mailbox threads and no
  // In-Reply-To at all. Nothing may read that reference back as the message being replied to.
  const reference = '<out-0002@fixture.email.test>';
  const envelope = {
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<CAF1a2b3c4d5e700@mail.example.test>',
    references: [reference],
    inReplyTo: undefined,
  };

  const result = accepted(await bundle.adapter.receive(await bundle.provider.createCallback(envelope)));

  assert.equal(result.threading.inReplyTo, undefined);
  assert.deepEqual(result.threading.references, [reference]);
  assert.equal(result.threading.rejectedCount, 0);
  // The restricted record keeps the same two facts apart.
  const [checkpoint] = bundle.guard.checkpoints();
  assert.equal(checkpoint?.deliveryFacts?.inReplyTo, undefined);
  assert.deepEqual(checkpoint?.deliveryFacts?.references, [reference]);

  // A retry of the same callback is a duplicate delivery, and what it reports is still the
  // admitted distinction rather than a reference promoted into a reply target.
  const repeat = await bundle.adapter.receive(
    await bundle.provider.createCallback(envelope, { signedAtSeconds: Math.floor(Date.parse(FIXTURE_NOW) / 1000) }),
  );
  assert.equal(repeat.kind, 'duplicate');
  assert.equal(bundle.deliveryRepository.size, 1);
  const [only] = bundle.guard.checkpoints();
  assert.equal(only?.deliveryFacts?.inReplyTo, undefined);
  assert.deepEqual(only?.deliveryFacts?.references, [reference]);
});

test('the same provider message id delivered to two mailboxes is two deliveries', async () => {
  // One company, two configured mailboxes. A provider message id is only unique inside the
  // mailbox that received it, so the second mailbox's copy is a delivery of its own.
  const mailboxes = [
    { ...FIXTURE_MAILBOX, mailboxId: 'mailbox-support-au', address: 'support@acme.example.test' },
    { ...FIXTURE_MAILBOX, mailboxId: 'mailbox-sales-au', address: 'sales@acme.example.test' },
  ];
  const bundle = createFixtureAdapter({ mailboxes });
  const base = {
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<CAF1a2b3c4d5e701@mail.example.test>',
  };

  const first = accepted(
    await bundle.adapter.receive(await bundle.provider.createCallback({ ...base, recipient: mailboxes[0]!.address })),
  );
  const second = accepted(
    await bundle.adapter.receive(await bundle.provider.createCallback({ ...base, recipient: mailboxes[1]!.address })),
  );

  assert.notEqual(first.message.messageId, second.message.messageId);
  assert.notEqual(first.message.delivery.deliveryId, second.message.delivery.deliveryId);
  // The provider's own identifier is preserved separately for provider semantics.
  assert.equal(first.message.delivery.provider, 'fixture-email');
  assert.equal(second.message.delivery.provider, 'fixture-email');
  assert.equal(bundle.deliveryRepository.size, 2);
  assert.deepEqual(
    bundle.deliveryRepository.records.map((record) => record.endpointRef).sort(),
    ['mailbox-sales-au', 'mailbox-support-au'],
  );
});

test('the claimed outbox holds the directory sender and the case-local reply route, and a later route change is a linked refusal', async () => {
  const bundle = createFixtureAdapter();

  // The thread parent: the first message of this case's conversation.
  const parent = outboundReply({ content: { kind: 'text', text: 'Your booking is held for Friday.' } });
  sent(await bundle.adapter.send({ message: parent, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }));
  const parentSent = bundle.channel.threads.listForCase(FIXTURE_COMPANY_ID, FIXTURE_CASE_ID)[0];
  assert.ok(parentSent !== undefined);
  const parentProviderId = parentSent.providerMessageId;

  // The caller presents its own spelling of the sending mailbox. The directory is the authority
  // for which mailbox sends, so the route that is claimed below cannot be that spelling.
  const presented = { ...FIXTURE_MAILBOX, address: 'Support@ACME.example.test' };
  const replySubject = 'Re: Move my booking to Friday';
  const reply = outboundReply({
    inReplyToMessageId: parent.messageId,
    content: { kind: 'text', text: 'Friday 6 March at 09:00 is confirmed.' },
  });

  const replied = sent(
    await bundle.adapter.send({ message: reply, caseOriginChannel: 'email', from: presented, subject: replySubject }),
  );
  assert.equal(replied.threading.mode, 'reply');

  const intents = bundle.guard.intents();
  assert.equal(intents.length, 2);
  const replyIntent = intents[1];
  assert.ok(replyIntent !== undefined);
  const claimedRoute = replyIntent.fields.providerRouting;
  assert.ok(claimedRoute !== undefined);
  if (claimedRoute.channel !== 'email') assert.fail('the claimed route is not a mail route');
  // The restricted outbox document holds the route this effect is dispatched with: the
  // directory's own sending address and this case's thread parent as the exact reply target and
  // the exact reference chain.
  assert.deepEqual(claimedRoute, {
    channel: 'email',
    from: FIXTURE_MAILBOX.address,
    inReplyTo: parentProviderId,
    references: [parentProviderId],
  });
  assert.notEqual(claimedRoute.from, presented.address);
  // The record was claimed before the port was called and settled by its definitive answer.
  assert.equal(replyIntent.claimToken !== undefined, true);
  assert.equal(replyIntent.status, 'sent');

  // The one fake send sees the sender and the threading headers the claim stored, verbatim.
  const replyDispatch = bundle.deliveries.dispatches[1];
  assert.ok(replyDispatch !== undefined);
  assert.equal(replyDispatch.from, claimedRoute.from);
  assert.notEqual(replyDispatch.from, presented.address);
  assert.deepEqual(replyDispatch.headers, {
    'In-Reply-To': parentProviderId,
    References: parentProviderId,
  });
  assert.equal(replyDispatch.subject, replySubject);
  assert.equal(replyDispatch.text, 'Friday 6 March at 09:00 is confirmed.');

  // The same effect id, the same rendered subject and the same body — now an ordinary update in
  // this case's thread rather than a reply to its parent, so the route it would leave through no
  // longer names the reply target or the reference.
  const update = await bundle.adapter.send({
    message: outboundReply({
      messageId: reply.messageId,
      content: { kind: 'text', text: 'Friday 6 March at 09:00 is confirmed.' },
    }),
    caseOriginChannel: 'email',
    from: FIXTURE_MAILBOX,
    subject: replySubject,
  });
  assert.equal(update.kind, 'withheld');
  if (update.kind !== 'withheld') return;
  assert.equal(update.code, 'replay_conflict');
  const refusal = bundle.guard
    .decisions()
    .find((decision) => decision.decisionId === update.decisionId);
  assert.ok(refusal !== undefined);
  assert.equal(refusal.outcome, 'block');
  assert.equal(refusal.stage, 'preparation');
  assert.equal(refusal.winningRule, 'replay_conflict');
  // Linked to the decision the effect was already dispatched under.
  assert.equal(refusal.previousDecisionId, replyIntent.decisionId);

  // Nothing second was stored, claimed or handed to the fake send.
  assert.equal(bundle.guard.intents().length, 2);
  assert.equal(bundle.guard.intents()[1]?.status, 'sent');
  assert.equal(bundle.deliveries.dispatches.length, 2);
  assert.equal(bundle.channel.threads.listForCase(FIXTURE_COMPANY_ID, FIXTURE_CASE_ID).length, 2);

  // The audit keeps the restricted routing out of it: no sending address, no reply target, no
  // reference chain and no route member.
  const audit = JSON.stringify(bundle.guard.decisions()).toLowerCase();
  for (const raw of [
    FIXTURE_MAILBOX.address,
    presented.address,
    parentProviderId,
    'providerrouting',
    'in-reply-to',
    'references',
  ]) {
    assert.equal(audit.includes(raw.toLowerCase()), false);
  }
});
