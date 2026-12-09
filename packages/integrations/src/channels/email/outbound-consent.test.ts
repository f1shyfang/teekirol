import assert from 'node:assert/strict';
import test from 'node:test';

import type { EmailOutboundResult } from './ports.js';
import {
  FIXTURE_COMPANY_ID,
  FIXTURE_CONSENT_GRANTED,
  FIXTURE_CONSENT_WITHHELD,
  FIXTURE_MAILBOX,
  FIXTURE_NOW,
  FIXTURE_OTHER_MAILBOX,
  createFixtureAdapter,
  outboundReply,
} from './fixtures.js';
import { createFixtureChannelGuard } from '../../testing/guard.js';

/**
 * Outbound email and channel consent.
 *
 * The reply belongs to the channel the customer used. Email is only sent for a conversation
 * that started on another channel when consent was captured and granted; the adapter refuses
 * the send rather than asking the provider to try.
 */

function sent(result: EmailOutboundResult): Extract<EmailOutboundResult, { kind: 'sent' }> {
  if (result.kind !== 'sent') assert.fail(`expected a sent message, got ${result.kind}`);
  return result;
}

function blocked(result: EmailOutboundResult): Extract<EmailOutboundResult, { kind: 'blocked' }> {
  if (result.kind !== 'blocked') assert.fail(`expected a blocked message, got ${result.kind}`);
  return result;
}

test('a reply goes out on the channel the customer used, without asking for consent', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();

  const result = sent(await bundle.adapter.send({ message, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }));

  assert.equal(result.messageId, message.messageId);
  assert.equal(result.sentAt, FIXTURE_NOW);
  assert.deepEqual(result.threading, { mode: 'new_thread' });
  assert.equal(bundle.deliveries.dispatches.length, 1);
  const dispatch = bundle.deliveries.dispatches[0];
  assert.ok(dispatch !== undefined);
  assert.equal(dispatch.from, FIXTURE_MAILBOX.address);
  assert.equal(dispatch.to, 'priya@example.test');
  assert.equal(dispatch.companyId, FIXTURE_COMPANY_ID);
  assert.equal(dispatch.text, message.content.text);
  assert.equal(dispatch.subject, 'Your teekirol request');
  assert.deepEqual(dispatch.headers, {});
});

test('emailing a customer who contacted us on another channel needs consent', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();

  const result = blocked(await bundle.adapter.send({ message, caseOriginChannel: 'voice', from: FIXTURE_MAILBOX }));

  assert.equal(result.code, 'consent_required');
  assert.match(result.detail, /voice/);
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('withheld or unrequested consent is not consent', async () => {
  const bundle = createFixtureAdapter();
  const withheld = blocked(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'web_chat',
      from: FIXTURE_MAILBOX,
      consent: FIXTURE_CONSENT_WITHHELD,
    }),
  );
  const unrequested = blocked(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'web_chat',
      from: FIXTURE_MAILBOX,
      consent: { status: 'not_requested' },
    }),
  );

  assert.equal(withheld.code, 'consent_required');
  assert.equal(unrequested.code, 'consent_required');
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('a consent refusal is a linked, typed guard decision before the terminal answer', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();

  const result = blocked(
    await bundle.adapter.send({ message, caseOriginChannel: 'voice', from: FIXTURE_MAILBOX }),
  );

  assert.equal(result.code, 'consent_required');
  assert.equal(bundle.deliveries.dispatches.length, 0);
  const [refusal] = bundle.guard.decisions();
  assert.equal(refusal?.outcome, 'block');
  assert.deepEqual(refusal?.reasonCodes, ['consent_missing']);
  assert.equal(refusal?.channel, 'email');
  assert.equal(refusal?.direction, 'outbound');
  assert.equal(refusal?.companyId, FIXTURE_COMPANY_ID);
  assert.equal(refusal?.caseId, message.caseId);
  assert.equal(refusal?.messageId, undefined);
  // Nothing about the refusal names the destination or the body.
  const dump = JSON.stringify(bundle.guard.decisions());
  assert.equal(dump.includes('priya@example.test'), false);
  assert.equal(dump.includes(message.content.text), false);

  // An unchanged retry is the same refusal, not a second decision.
  const retry = blocked(
    await bundle.adapter.send({ message, caseOriginChannel: 'voice', from: FIXTURE_MAILBOX }),
  );
  assert.equal(retry.code, 'consent_required');
  assert.equal(bundle.guard.decisions().length, 1);
});

test('a consent refusal that cannot be recorded asks the sender to retry', async () => {
  const guard = createFixtureChannelGuard({ now: () => FIXTURE_NOW });
  const bundle = createFixtureAdapter({ guard });
  guard.faults.fail(new Error('the decision ledger is down'));

  const result = await bundle.adapter.send({
    message: outboundReply(),
    caseOriginChannel: 'voice',
    from: FIXTURE_MAILBOX,
  });

  // No durable outcome was recorded, so nothing is acknowledged as refused.
  assert.equal(result.kind, 'guard_unavailable');
  assert.equal(bundle.deliveries.dispatches.length, 0);

  guard.faults.clear();
  const retried = blocked(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'voice',
      from: FIXTURE_MAILBOX,
    }),
  );
  assert.equal(retried.code, 'consent_required');
  assert.equal(bundle.guard.decisions().length, 1);
});

test('granted consent allows the channel change', async () => {
  const bundle = createFixtureAdapter();
  const result = sent(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'voice',
      from: FIXTURE_MAILBOX,
      consent: FIXTURE_CONSENT_GRANTED,
    }),
  );

  assert.equal(result.messageId.length, 36);
  assert.equal(bundle.deliveries.dispatches.length, 1);
});

test('the email adapter refuses a message addressed to another channel', async () => {
  const bundle = createFixtureAdapter();
  const result = blocked(
    await bundle.adapter.send({
      message: outboundReply({ to: { channel: 'sms', address: '+61412345678' } }),
      caseOriginChannel: 'email',
      from: FIXTURE_MAILBOX,
    }),
  );

  assert.equal(result.code, 'not_email_channel');
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('a mailbox from another company cannot send for this message', async () => {
  const bundle = createFixtureAdapter();
  const result = blocked(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'email',
      from: FIXTURE_OTHER_MAILBOX,
      consent: FIXTURE_CONSENT_GRANTED,
    }),
  );

  assert.equal(result.code, 'company_mismatch');
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('a message that does not match the contract is not sent', async () => {
  const bundle = createFixtureAdapter();
  const result = blocked(
    await bundle.adapter.send({
      message: outboundReply({ content: { kind: 'text', text: '' } }),
      caseOriginChannel: 'email',
      from: FIXTURE_MAILBOX,
    }),
  );

  assert.equal(result.code, 'invalid_message');
  assert.match(result.detail, /text/);
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('a destination that is not an email address is not sent', async () => {
  const bundle = createFixtureAdapter();
  const result = blocked(
    await bundle.adapter.send({
      message: outboundReply({ to: { channel: 'email', address: 'priya at example' } }),
      caseOriginChannel: 'email',
      from: FIXTURE_MAILBOX,
    }),
  );

  assert.equal(result.code, 'invalid_message');
  assert.equal(bundle.deliveries.dispatches.length, 0);
});

test('a provider rejection is reported and records no sent message', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();
  bundle.deliveries.queueResponse({
    kind: 'rejected',
    code: 'recipient_suppressed',
    detail: 'the provider has suppressed this recipient',
    sentAt: FIXTURE_NOW,
  });

  const result = await bundle.adapter.send({ message, caseOriginChannel: 'email', from: FIXTURE_MAILBOX });

  assert.equal(result.kind, 'rejected');
  if (result.kind !== 'rejected') return;
  assert.equal(result.code, 'recipient_suppressed');
  assert.deepEqual(result.threading, { mode: 'new_thread' });
  assert.equal(bundle.deliveries.dispatches.length, 1);
  assert.equal(bundle.channel.threads.listForCase(message.companyId, message.caseId).length, 0);
});

test('an unknown provider outcome is never auto-resent: the intent is already claimed', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();
  bundle.deliveries.queueResponse({
    kind: 'unknown',
    reason: 'timeout',
    detail: 'the provider did not answer within 10s',
    sentAt: FIXTURE_NOW,
  });

  const first = await bundle.adapter.send({ message, caseOriginChannel: 'email', from: FIXTURE_MAILBOX });
  assert.equal(first.kind, 'unknown');
  if (first.kind !== 'unknown') return;
  assert.equal(first.reason, 'timeout');
  assert.equal(bundle.channel.threads.listForCase(message.companyId, message.caseId).length, 0);

  // One local dispatch attempt was claimed with the intent, so a retry does not send again;
  // the caller reconciles the provider's own message id instead of risking a second email.
  const retry = await bundle.adapter.send({ message, caseOriginChannel: 'email', from: FIXTURE_MAILBOX });
  assert.equal(retry.kind, 'already_dispatched');
  if (retry.kind !== 'already_dispatched') return;
  assert.equal(bundle.deliveries.dispatches.length, 1);
  assert.ok(bundle.guard.intents().some((intent) => intent.logicalRequestId.length > 0));
});

test('sending the same outbound message twice asks the provider once', async () => {
  const bundle = createFixtureAdapter();
  const message = outboundReply();
  const command = { message, caseOriginChannel: 'email' as const, from: FIXTURE_MAILBOX };

  const first = sent(await bundle.adapter.send(command));
  const second = await bundle.adapter.send(command);

  assert.equal(second.kind, 'duplicate');
  if (second.kind !== 'duplicate') return;
  assert.equal(second.providerMessageId, first.providerMessageId);
  assert.equal(bundle.deliveries.dispatches.length, 1);
  assert.equal(bundle.channel.threads.listForCase(message.companyId, message.caseId).length, 1);
});
