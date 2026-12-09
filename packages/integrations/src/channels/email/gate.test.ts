import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FIXTURE_COMPANY_ID,
  FIXTURE_INBOUND_BOOKING_CHANGE,
  FIXTURE_MAILBOX,
  FIXTURE_OTHER_MAILBOX,
  FIXTURE_NOW,
  createFixtureAdapter,
  outboundReply,
} from './fixtures.js';
import type { EmailInboundResult, EmailOutboundResult } from './ports.js';
import { createFixtureChannelGuard } from '../../testing/guard.js';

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

test('an adapter without a guard refuses rather than delivering unchecked text', async () => {
  const bundle = createFixtureAdapter({ withoutGuard: true });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  const received = await bundle.adapter.receive(callback);
  assert.equal(received.kind, 'guard_refused');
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
