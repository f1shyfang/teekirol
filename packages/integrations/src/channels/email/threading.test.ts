import assert from 'node:assert/strict';
import test from 'node:test';

import { buildReplySubject, isMessageId, parseMessageIds } from './headers.js';
import { InMemoryEmailThreadStore, resolveThreading } from './threading.js';
import {
  FIXTURE_CASE_ID,
  FIXTURE_COMPANY_ID,
  FIXTURE_MAILBOX,
  FIXTURE_NOW,
  FIXTURE_OTHER_COMPANY_ID,
  FIXTURE_OTHER_MAILBOX,
  createFixtureAdapter,
  outboundReply,
} from './fixtures.js';
import type { EmailOutboundResult } from './ports.js';

/**
 * Reply threading.
 *
 * A reply is threaded only under a message this case sent. Following an outside reference
 * would let a stranger address their way into another conversation, so an unresolved
 * reference starts a new thread and is reported instead.
 */

function sent(result: EmailOutboundResult): Extract<EmailOutboundResult, { kind: 'sent' }> {
  if (result.kind !== 'sent') assert.fail(`expected a sent message, got ${result.kind}`);
  return result;
}

test('the first reply to a customer starts a thread with no reply headers', async () => {
  const bundle = createFixtureAdapter();
  const result = sent(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'email',
      from: FIXTURE_MAILBOX,
    }),
  );

  assert.deepEqual(result.threading, { mode: 'new_thread' });
  assert.deepEqual(bundle.deliveries.dispatches[0]?.headers, {});
});

test('a follow-up reply threads under the message this case sent', async () => {
  const bundle = createFixtureAdapter();
  const first = outboundReply();
  const firstSent = sent(
    await bundle.adapter.send({ message: first, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }),
  );

  const followUp = outboundReply({ inReplyToMessageId: first.messageId });
  const second = sent(
    await bundle.adapter.send({
      message: followUp,
      caseOriginChannel: 'email',
      from: FIXTURE_MAILBOX,
      subject: 'Move my booking to Friday',
    }),
  );

  assert.equal(second.threading.mode, 'reply');
  if (second.threading.mode !== 'reply') return;
  assert.equal(second.threading.inReplyTo, firstSent.providerMessageId);
  const dispatch = bundle.deliveries.dispatches[1];
  assert.ok(dispatch !== undefined);
  assert.equal(dispatch.headers['In-Reply-To'], firstSent.providerMessageId);
  assert.equal(dispatch.headers.References, firstSent.providerMessageId);
  assert.equal(dispatch.subject, 'Re: Move my booking to Friday');
});

test('a reference to a message sent for another case is not followed', async () => {
  const bundle = createFixtureAdapter();
  const first = outboundReply();
  sent(await bundle.adapter.send({ message: first, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }));

  const otherCase = outboundReply({
    caseId: '7c7b6a5f-4e3d-4c2b-8a1f-9e8d7c6b5a49',
    inReplyToMessageId: first.messageId,
  });
  const result = sent(
    await bundle.adapter.send({ message: otherCase, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }),
  );

  assert.equal(result.threading.mode, 'new_thread');
  if (result.threading.mode !== 'new_thread') return;
  assert.equal(result.threading.ignoredReference, first.messageId);
  assert.deepEqual(bundle.deliveries.dispatches[1]?.headers, {});
});

test('a reference to a message sent by another company is not followed', async () => {
  const bundle = createFixtureAdapter();
  const first = outboundReply();
  sent(await bundle.adapter.send({ message: first, caseOriginChannel: 'email', from: FIXTURE_MAILBOX }));

  const otherCompany = outboundReply({
    companyId: FIXTURE_OTHER_COMPANY_ID,
    inReplyToMessageId: first.messageId,
  });
  const result = sent(
    await bundle.adapter.send({
      message: otherCompany,
      caseOriginChannel: 'email',
      from: FIXTURE_OTHER_MAILBOX,
    }),
  );

  assert.equal(result.threading.mode, 'new_thread');
});

test('line breaks in a subject cannot become a header', async () => {
  const bundle = createFixtureAdapter();
  const result = sent(
    await bundle.adapter.send({
      message: outboundReply(),
      caseOriginChannel: 'email',
      from: FIXTURE_MAILBOX,
      subject: 'Re: Move my booking\r\nBcc: attacker@example.test',
    }),
  );

  const dispatch = bundle.deliveries.dispatches[0];
  assert.ok(dispatch !== undefined);
  assert.doesNotMatch(dispatch.subject, /[\r\n]/);
  assert.match(dispatch.subject, /^Re: /);
  assert.equal(result.threading.mode, 'new_thread');
});

test('stored provider ids that are not Message-IDs are never used for threading', async () => {
  const threads = new InMemoryEmailThreadStore();
  await threads.recordSentMessage({
    companyId: FIXTURE_COMPANY_ID,
    caseId: FIXTURE_CASE_ID,
    messageId: '44444444-0000-4000-8000-000000000099',
    providerMessageId: 'not-a-message-id',
    subject: 'Move my booking to Friday',
    recordedAt: FIXTURE_NOW,
  });

  const resolution = await resolveThreading({
    threads,
    companyId: FIXTURE_COMPANY_ID,
    caseId: FIXTURE_CASE_ID,
    inReplyToMessageId: '44444444-0000-4000-8000-000000000099',
  });

  assert.deepEqual(resolution.outcome, {
    mode: 'new_thread',
    ignoredReference: '44444444-0000-4000-8000-000000000099',
  });
  assert.deepEqual(resolution.headers, {});
});

test('reply subjects collapse repeat prefixes and cap their length', () => {
  assert.equal(buildReplySubject('Re: Re: Re: Move my booking to Friday', 'fallback'), 'Re: Move my booking to Friday');
  assert.equal(buildReplySubject(undefined, 'Your teekirol request'), 'Re: Your teekirol request');
  assert.equal(buildReplySubject('   ', 'Your teekirol request'), 'Re: Your teekirol request');
  const long = buildReplySubject(`${'a'.repeat(400)}`, 'fallback');
  assert.equal(long.length <= 180, true);
});

test('only well formed Message-IDs are accepted for threading', () => {
  assert.equal(isMessageId('<CAF1a2b3c4d5e6f7@mail.example.test>'), true);
  assert.equal(isMessageId('CAF1a2b3c4d5e6f7@mail.example.test'), false);
  assert.equal(isMessageId('<a@b>\r\nBcc: x@y'), false);

  const parsed = parseMessageIds('<one@example.test> garbage <two@example.test>');
  assert.deepEqual(parsed.valid, ['<one@example.test>', '<two@example.test>']);
  assert.deepEqual(parsed.rejected, ['garbage']);
});
