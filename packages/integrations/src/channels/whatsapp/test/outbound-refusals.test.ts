import assert from 'node:assert/strict';
import test from 'node:test';

import type { OutboundMessage } from '@teekirol/shared-types';

import { fixedClock } from '../clock.js';
import { createInMemorySentLedger, createWhatsAppReplyService, type ReplyConversation } from '../outbound.js';
import { createFixtureTransport } from '../transport.js';
import { createFixtureChannelGuard, type FixtureChannelGuard } from '../../../testing/guard.js';
import { loadOutboundFixture, replyTo } from './support/fixtures.js';
import {
  BUSINESS_NUMBER,
  CALLBACK_RECEIVED_AT,
  COMPANY_ID,
  CUSTOMER_ADDRESS,
  MESSAGE_RECEIVED_AT,
} from './support/harness.js';

/**
 * The three outbound policy denials — consent, closed reply window and refused template — are
 * terminal only once the platform holds a scoped record of them. These are synthetic checks of
 * that ordering and of the one retryable answer a denial gets when the record cannot be written:
 * no provider, no network, and the real fixture guard over an in-memory store.
 */

const CONVERSATION: ReplyConversation = {
  business: BUSINESS_NUMBER,
  customer: CUSTOMER_ADDRESS,
  lastInboundAt: MESSAGE_RECEIVED_AT,
};

/** Long enough before the fixture clock that only a template may be sent. */
const STALE_CONVERSATION: ReplyConversation = {
  ...CONVERSATION,
  lastInboundAt: '2026-03-01T00:00:00.000Z',
};

/** The only retryable answer a denial gets when it could not be recorded. */
const GUARD_UNAVAILABLE_DETAIL = 'the platform could not decide this send; retry it';

function queued(outbound: OutboundMessage): OutboundMessage {
  return { ...outbound, status: 'queued' };
}

function baseReply(): OutboundMessage {
  return queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));
}

/** A reply to another address, which is a consent denial without a grant for it. */
function elsewhere(): OutboundMessage {
  return { ...baseReply(), to: { channel: 'whatsapp', address: '+61400000000' } };
}

function templateReply(text: string): OutboundMessage {
  return { ...baseReply(), content: { kind: 'template', text, templateId: 'booking_update_v1' } };
}

function createHarness(
  options: { readonly guard?: FixtureChannelGuard | null } = {},
) {
  const transport = createFixtureTransport({ clock: fixedClock([CALLBACK_RECEIVED_AT]) });
  const ledger = createInMemorySentLedger();
  const guard = options.guard === undefined ? createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT }) : options.guard;
  const service = createWhatsAppReplyService({
    transport,
    ledger,
    clock: fixedClock([CALLBACK_RECEIVED_AT]),
    // A `null` guard means a channel composed without the platform guard at all.
    ...(guard === null ? {} : { guard: guard.guard }),
  });
  return { transport, ledger, service, guard };
}

test('a consent denial is recorded as an outbound refusal before it is answered', async () => {
  const { transport, service, guard } = createHarness();
  assert.notEqual(guard, null);
  if (guard === null) return;

  const outcome = await service.sendReply({ outbound: elsewhere(), conversation: CONVERSATION });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'consent_required');
  assert.equal(transport.sent.length, 0);

  const decisions = guard.decisions();
  assert.equal(decisions.length, 1);
  const refusal = decisions[0];
  assert.equal(refusal?.companyId, COMPANY_ID);
  assert.equal(refusal?.channel, 'whatsapp');
  assert.equal(refusal?.direction, 'outbound');
  assert.equal(refusal?.stage, 'effect_claim');
  assert.equal(refusal?.outcome, 'block');
  assert.equal(refusal?.winningRule, 'consent_missing');
  assert.deepEqual(refusal?.reasonCodes, ['consent_missing']);
  // The record is scoped, not content-bearing: the refused body is nowhere in it.
  assert.equal(JSON.stringify(decisions).includes('Your booking is moved to Friday'), false);
});

test('a closed reply window is recorded as an outbound refusal before it is answered', async () => {
  const { transport, service, guard } = createHarness();
  assert.notEqual(guard, null);
  if (guard === null) return;

  const outcome = await service.sendReply({ outbound: baseReply(), conversation: STALE_CONVERSATION });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'template_required');
  assert.equal(transport.sent.length, 0);

  const decisions = guard.decisions();
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.companyId, COMPANY_ID);
  assert.equal(decisions[0]?.direction, 'outbound');
  assert.equal(decisions[0]?.outcome, 'block');
  assert.deepEqual(decisions[0]?.reasonCodes, ['messaging_window_closed']);
});

test('a refused template is recorded under its own reason before it is answered', async () => {
  // No catalogue is configured, so the projection cannot resolve the template it names.
  const { transport, service, guard } = createHarness();
  assert.notEqual(guard, null);
  if (guard === null) return;
  const reply = templateReply(baseReply().content.text);

  const outcome = await service.sendReply({ outbound: reply, conversation: CONVERSATION });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'template_unapproved');
  assert.equal(outcome.guardCode, 'template_unapproved');
  assert.equal(transport.sent.length, 0);

  const decisions = guard.decisions();
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.companyId, COMPANY_ID);
  assert.equal(decisions[0]?.channel, 'whatsapp');
  assert.equal(decisions[0]?.direction, 'outbound');
  assert.equal(decisions[0]?.outcome, 'block');
  assert.deepEqual(decisions[0]?.reasonCodes, ['template_unapproved']);
});

test('repeating a denial reuses the recorded refusal instead of appending a second one', async () => {
  const { service, guard } = createHarness();
  assert.notEqual(guard, null);
  if (guard === null) return;

  const first = await service.sendReply({ outbound: elsewhere(), conversation: CONVERSATION });
  const retry = await service.sendReply({ outbound: elsewhere(), conversation: CONVERSATION });

  assert.equal(first.kind === 'rejected' && first.reason, 'consent_required');
  assert.equal(retry.kind === 'rejected' && retry.reason, 'consent_required');
  // One company, one number, one message id, one reason: the same scoped refusal answers both.
  assert.equal(guard.decisions().length, 1);
});

test('a consent denial that cannot be recorded is retryable, not acknowledged', async () => {
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const { transport, service } = createHarness({ guard });
  // The next guard transaction — here the refusal write — finds its storage unreachable.
  guard.faults.fail();

  const outcome = await service.sendReply({ outbound: elsewhere(), conversation: CONVERSATION });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'guard_unavailable');
  assert.equal(outcome.detail, GUARD_UNAVAILABLE_DETAIL);
  assert.equal(transport.sent.length, 0);
  // Nothing was recorded, so the attempt is still owed a durable decision.
  assert.equal(guard.decisions().length, 0);
});

test('a template denial that cannot be recorded is retryable, not acknowledged', async () => {
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const { transport, service } = createHarness({ guard });
  guard.faults.fail();

  const outcome = await service.sendReply({
    outbound: templateReply(baseReply().content.text),
    conversation: CONVERSATION,
  });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'guard_unavailable');
  assert.equal(outcome.detail, GUARD_UNAVAILABLE_DETAIL);
  assert.equal(transport.sent.length, 0);
  assert.equal(guard.decisions().length, 0);
});

test('a channel with no guard cannot acknowledge a denial it did not record', async () => {
  const { transport, service } = createHarness({ guard: null });

  const outcome = await service.sendReply({ outbound: elsewhere(), conversation: CONVERSATION });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'guard_unavailable');
  assert.equal(outcome.detail, GUARD_UNAVAILABLE_DETAIL);
  assert.equal(transport.sent.length, 0);
});
