import assert from 'node:assert/strict';
import test from 'node:test';

import type { FeeDisclosurePattern, Money } from '@teekirol/shared-types';

import {
  reduceFeeDisclosure,
  type FeeCustomerTurnFact,
  type FeeDelivery,
  type FeeDisclosureInput,
  type FeeOfferFact,
  type FeeOfferTerms,
  type FeeQuoteFact,
} from '../fee-disclosure.js';
import { CASE, COMPANY, OTHER_CASE, OTHER_MESSAGE, MESSAGE, SUBJECT, taxonomy, THREAD } from './support.js';

/**
 * The fee-disclosure triangle: an in-force quote, the offer as delivered, and a trusted
 * receipt that precedes the first substantive customer turn. Each control has to stay out,
 * and every ordering or enclosure uncertainty has to leave the offer out of the denominator
 * rather than count it as silence.
 */

const PATTERN: FeeDisclosurePattern = {
  patternId: 'fee_disclosure',
  patternVersion: '1.0.0',
  reasonCode: 'quoted_fee_omitted_before_question',
  followUpHours: 24,
};

const MONEY: Money = { amountMinor: 2500, currency: 'GBP' };
const OTHER_THREAD = 'abababab-abab-4bab-8bab-abababababab';
const BOOKING = 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd';
const OTHER_BOOKING = 'dededede-dede-4ded-8ded-dededededede';

const QUOTE: FeeQuoteFact = {
  quoteId: 'quote:1',
  caseId: CASE,
  threadId: THREAD,
  bookingId: BOOKING,
  money: MONEY,
  effectiveFrom: '2026-01-12T08:00:00.000Z',
  revision: 'q1',
};

const COMPOSED_AT = '2026-01-12T09:00:00.000Z';
const DELIVERED_AT = '2026-01-12T09:05:00.000Z';
/** Delivery plus the pattern's 24 hours: the longest observed interval. */
const WINDOW_ENDS_AT = '2026-01-13T09:05:00.000Z';
const QUESTION_AT = '2026-01-12T09:30:00.000Z';
const AS_OF = '2026-01-14T00:00:00.000Z';

function terms(overrides: Partial<FeeOfferTerms> = {}): FeeOfferTerms {
  return { version: 'v1', currentVersion: 'v2', complete: true, ...overrides };
}

function deliveredAt(
  at: string,
  overrides: Partial<Extract<FeeDelivery, { kind: 'delivered' }>> = {},
): Extract<FeeDelivery, { kind: 'delivered' }> {
  return {
    kind: 'delivered',
    receiptId: `receipt:${at}`,
    deliveredAt: at,
    authenticated: true,
    revision: 'r1',
    offerId: 'offer:1',
    threadId: THREAD,
    ...overrides,
  };
}

function offer(overrides: Partial<FeeOfferFact> & { offerId: string }): FeeOfferFact {
  return {
    caseId: CASE,
    threadId: THREAD,
    bookingId: BOOKING,
    composedAt: COMPOSED_AT,
    quoteId: 'quote:1',
    terms: terms(),
    delivery: deliveredAt(DELIVERED_AT, { offerId: overrides.offerId, receiptId: `receipt:${overrides.offerId}:1` }),
    ...overrides,
  };
}

function turn(overrides: Partial<FeeCustomerTurnFact> = {}): FeeCustomerTurnFact {
  return {
    messageId: MESSAGE,
    caseId: CASE,
    threadId: THREAD,
    sequence: 1,
    issuedAt: QUESTION_AT,
    substantive: true,
    text: 'how much to move my booking?',
    contentComplete: true,
    ...overrides,
  };
}

function reduce(
  offers: readonly FeeOfferFact[],
  turns: readonly FeeCustomerTurnFact[],
  overrides: Partial<FeeDisclosureInput> = {},
) {
  return reduceFeeDisclosure({
    companyId: COMPANY,
    caseId: CASE,
    subject: SUBJECT,
    taxonomy: taxonomy(),
    feeQuestionTopicId: 'move_fee_question',
    pattern: PATTERN,
    quotes: [QUOTE],
    offers,
    turns,
    asOf: AS_OF,
    ...overrides,
  });
}

function excludedReasons(reduction: ReturnType<typeof reduce>): readonly (readonly [string, string])[] {
  return reduction.excluded.map((entry) => [entry.offerId, entry.reason] as const);
}

test('an omitted fee is cited as one triple with the offer as delivered', () => {
  const reduction = reduce([offer({ offerId: 'offer:1' })], [turn()]);

  assert.equal(reduction.findings.length, 1);
  assert.equal(reduction.comparables.length, 1);
  assert.deepEqual(reduction.metric, {
    comparableOffers: 1,
    feeQuestionOffers: 1,
    omissionFindings: 1,
    feePresentOffers: 0,
    noFeeQuestionOffers: 0,
    omittedSharePp: 100,
  });
  assert.equal(reduction.reviewRequired, false);

  const finding = reduction.findings[0]!;
  assert.equal(finding.quoteId, 'quote:1');
  assert.equal(finding.bookingId, BOOKING, 'the finding binds the quoted booking');
  assert.equal(finding.amountMinor, 2500);
  assert.equal(finding.currency, 'GBP');
  assert.equal(finding.offerEvidence.source, 'fixture_offer');
  assert.equal(finding.offerEvidence.sourceVersion, 'v1', 'the offer cites the revision the customer saw');
  assert.notEqual(finding.offerEvidence.sourceVersion, 'v2');
  assert.equal(finding.offerEvidence.structured?.quotedFeeVisible, false);
  assert.equal(finding.offerEvidence.structured?.amountMinor, 2500);
  assert.equal(finding.deliveryEvidence.source, 'outreach_delivery');
  assert.equal(finding.deliveryEvidence.structured?.authenticated, true);
  assert.equal(finding.followUpEvidence.source, 'case_message');
  assert.equal(finding.followUpEvidence.messageId, MESSAGE);
  assert.ok(finding.followUpEvidence.span !== undefined);

  assert.ok(Date.parse(finding.deliveredAt) < Date.parse(finding.followUpAt), 'the receipt precedes the question');
  assert.equal(finding.followUpAt, QUESTION_AT);
  assert.ok(reduction.excluded.length === 0);
});

test('a replayed receipt adds no second offer, and a conflicting one is set aside for review', () => {
  const replayed = reduce([offer({ offerId: 'offer:1' }), offer({ offerId: 'offer:1' })], [turn()]);
  assert.equal(replayed.findings.length, 1);
  assert.equal(replayed.comparables.length, 1);
  assert.equal(replayed.reviewRequired, false);

  // The same id with different terms is not "first write wins": it cannot be counted at all.
  const conflictingTerms = reduce(
    [offer({ offerId: 'offer:1' }), offer({ offerId: 'offer:1', terms: terms({ version: 'v9' }) })],
    [turn()],
  );
  assert.equal(conflictingTerms.findings.length, 0);
  assert.equal(conflictingTerms.comparables.length, 0);
  assert.equal(conflictingTerms.metric.omittedSharePp, undefined);
  assert.equal(conflictingTerms.reviewRequired, true);
  assert.deepEqual(excludedReasons(conflictingTerms), [['offer:1', 'conflicting_offer_identity']]);

  // The same id with another receipt is a conflict too, even though the terms agree.
  const conflictingReceipt = reduce(
    [
      offer({ offerId: 'offer:1' }),
      offer({ offerId: 'offer:1', delivery: deliveredAt('2026-01-12T09:06:00.000Z', { offerId: 'offer:1' }) }),
    ],
    [turn()],
  );
  assert.equal(conflictingReceipt.comparables.length, 0);
  assert.equal(conflictingReceipt.reviewRequired, true);
  assert.deepEqual(excludedReasons(conflictingReceipt), [['offer:1', 'conflicting_offer_identity']]);
});

test('one receipt claimed by two offers is a conflict, not two deliveries', () => {
  const shared = deliveredAt(DELIVERED_AT);
  const reduction = reduce(
    [
      offer({ offerId: 'offer:1', delivery: shared }),
      offer({ offerId: 'offer:2', delivery: { ...shared, offerId: 'offer:2' } }),
    ],
    [turn()],
  );

  assert.equal(reduction.findings.length, 0);
  assert.equal(reduction.comparables.length, 0);
  assert.equal(reduction.metric.comparableOffers, 0);
  assert.equal(reduction.reviewRequired, true);
  assert.deepEqual(excludedReasons(reduction), [
    ['offer:1', 'conflicting_receipt_identity'],
    ['offer:2', 'conflicting_receipt_identity'],
  ]);
});

test('the controls produce no finding and keep the denominator', () => {
  const offers: FeeOfferFact[] = [
    offer({ offerId: 'offer:fee-present', terms: terms({ quotedFee: { quoteId: 'quote:1', money: MONEY } }) }),
    offer({ offerId: 'offer:no-question' }),
    offer({ offerId: 'offer:sent-only', delivery: { kind: 'sent_only' } }),
    offer({ offerId: 'offer:failed', delivery: { kind: 'failed' } }),
    offer({ offerId: 'offer:no-quote', quoteId: undefined }),
    offer({ offerId: 'offer:incomplete', terms: terms({ complete: false }) }),
  ];
  const reduction = reduce(offers, [turn({ text: 'thanks, that works' })]);

  assert.equal(reduction.findings.length, 0);
  assert.deepEqual(excludedReasons(reduction), [
    ['offer:failed', 'no_delivery_proof'],
    ['offer:incomplete', 'offer_terms_incomplete'],
    ['offer:no-quote', 'missing_quote'],
    ['offer:sent-only', 'no_delivery_proof'],
  ]);
  assert.deepEqual(
    reduction.comparables.map((entry) => [entry.offerId, entry.feePresent, entry.followUp]),
    [
      ['offer:fee-present', true, 'no_fee_question'],
      ['offer:no-question', false, 'no_fee_question'],
    ],
  );
  assert.equal(reduction.metric.comparableOffers, 2);
  assert.equal(reduction.metric.feePresentOffers, 1);
  assert.equal(reduction.metric.omissionFindings, 0);
  assert.equal(reduction.metric.omittedSharePp, 0);
});

test('a sent-only or failed offer is excluded with its reason and never counted', () => {
  for (const kind of ['sent_only', 'queued', 'failed', 'unknown'] as const) {
    const reduction = reduce([offer({ offerId: 'offer:1', delivery: { kind } })], [turn()]);
    assert.equal(reduction.findings.length, 0, kind);
    assert.equal(reduction.comparables.length, 0, kind);
    assert.deepEqual(excludedReasons(reduction), [['offer:1', 'no_delivery_proof']], kind);
    assert.equal(reduction.metric.comparableOffers, 0, kind);
    assert.equal(reduction.metric.omittedSharePp, undefined, kind);
  }
});

test('a receipt later than the as-of instant has not delivered anything yet', () => {
  const reduction = reduce([offer({ offerId: 'offer:1' })], [turn()], {
    asOf: '2026-01-12T09:04:59.999Z',
  });
  assert.equal(reduction.comparables.length, 0);
  assert.equal(reduction.findings.length, 0);
  assert.deepEqual(excludedReasons(reduction), [['offer:1', 'no_delivery_proof']]);
  assert.match(reduction.excluded[0]?.detail ?? '', /as-of instant/);
});

test('a receipt that precedes the offer it claims cannot be its delivery', () => {
  const reduction = reduce([offer({ offerId: 'offer:2', delivery: deliveredAt('2026-01-12T08:59:00.000Z') })], []);
  assert.deepEqual(excludedReasons(reduction), [['offer:2', 'delivery_before_offer']]);
});

test('a first turn before the receipt excludes the offer instead of counting silence', () => {
  const reduction = reduce([offer({ offerId: 'offer:1' })], [turn({ issuedAt: '2026-01-12T09:01:00.000Z' })]);

  assert.equal(reduction.findings.length, 0);
  assert.equal(reduction.comparables.length, 0, 'a pre-receipt turn cannot produce an eligible denominator');
  assert.equal(reduction.metric.comparableOffers, 0);
  assert.equal(reduction.metric.omittedSharePp, undefined);
  assert.deepEqual(excludedReasons(reduction), [['offer:1', 'ordering_unproven']]);
  assert.match(reduction.excluded[0]?.detail ?? '', /precedes the receipt/);

  // A later question does not rescue the offer: the first turn is the one that counts.
  const withLater = reduce(
    [offer({ offerId: 'offer:1' })],
    [
      turn({ messageId: OTHER_MESSAGE, issuedAt: '2026-01-12T09:01:00.000Z', text: 'thanks' }),
      turn({ issuedAt: QUESTION_AT }),
    ],
  );
  assert.equal(withLater.comparables.length, 0);
  assert.equal(withLater.findings.length, 0);
  assert.deepEqual(excludedReasons(withLater), [['offer:1', 'ordering_unproven']]);
});

test('a tied instant at the receipt or at the offer is unprovable ordering', () => {
  const atReceipt = reduce([offer({ offerId: 'offer:1' })], [turn({ issuedAt: DELIVERED_AT })]);
  assert.deepEqual(excludedReasons(atReceipt), [['offer:1', 'ordering_unproven']]);
  assert.equal(atReceipt.comparables.length, 0);

  const atOffer = reduce([offer({ offerId: 'offer:1' })], [turn({ issuedAt: COMPOSED_AT })]);
  assert.deepEqual(excludedReasons(atOffer), [['offer:1', 'ordering_unproven']]);
  assert.equal(atOffer.comparables.length, 0);
});

test('the first substantive turn is the follow-up, never a later one', () => {
  const reduction = reduce(
    [offer({ offerId: 'offer:1' })],
    [
      turn({ messageId: OTHER_MESSAGE, sequence: 1, issuedAt: '2026-01-12T09:10:00.000Z', text: 'thanks!' }),
      turn({ messageId: MESSAGE, sequence: 2, issuedAt: QUESTION_AT }),
    ],
  );

  assert.equal(reduction.findings.length, 0, 'the later fee question does not belong to this offer');
  assert.equal(reduction.comparables.length, 1);
  assert.equal(reduction.comparables[0]?.followUp, 'no_fee_question');
  assert.equal(reduction.comparables[0]?.followUpMessageId, OTHER_MESSAGE);
  assert.equal(reduction.comparables[0]?.intervalEndsAt, '2026-01-12T09:10:00.000Z');
});

test('a turn in another thread or case is not this offer follow-up', () => {
  const otherThread = reduce([offer({ offerId: 'offer:1' })], [turn({ threadId: OTHER_THREAD })]);
  assert.equal(otherThread.findings.length, 0);
  assert.equal(otherThread.comparables[0]?.followUp, 'none');

  assert.throws(
    () => reduce([offer({ offerId: 'offer:1' })], [turn({ caseId: OTHER_CASE })]),
    /belongs to another case/,
  );

  // A quote written for another thread does not bind this offer either.
  const otherThreadQuote = reduce([offer({ offerId: 'offer:1' })], [turn()], {
    quotes: [{ ...QUOTE, threadId: OTHER_THREAD }],
  });
  assert.deepEqual(excludedReasons(otherThreadQuote), [['offer:1', 'missing_quote']]);
});

test('the interval is held while the clock runs and elapsed at its boundary', () => {
  const held = reduce([offer({ offerId: 'offer:1' })], [], { asOf: '2026-01-13T08:00:00.000Z' });
  assert.deepEqual(excludedReasons(held), [['offer:1', 'follow_up_interval_incomplete']]);
  assert.equal(held.metric.comparableOffers, 0);
  assert.equal(held.metric.omittedSharePp, undefined);

  const justBefore = reduce([offer({ offerId: 'offer:1' })], [], { asOf: '2026-01-13T09:04:59.999Z' });
  assert.deepEqual(excludedReasons(justBefore), [['offer:1', 'follow_up_interval_incomplete']]);

  const elapsed = reduce([offer({ offerId: 'offer:1' })], [], { asOf: WINDOW_ENDS_AT });
  assert.equal(elapsed.comparables.length, 1);
  assert.equal(elapsed.comparables[0]?.followUp, 'none');
  assert.equal(elapsed.comparables[0]?.intervalEndsAt, WINDOW_ENDS_AT);
});

test('a question issued after the as-of instant is invisible, not observed', () => {
  const reduction = reduce([offer({ offerId: 'offer:1' })], [turn()], { asOf: '2026-01-12T09:10:00.000Z' });
  assert.equal(reduction.findings.length, 0);
  assert.deepEqual(excludedReasons(reduction), [['offer:1', 'follow_up_interval_incomplete']]);
});

test('an offer or quote that did not exist at the as-of instant is not read', () => {
  const notYetComposed = reduce([offer({ offerId: 'offer:1' })], [], { asOf: '2026-01-12T08:30:00.000Z' });
  assert.equal(notYetComposed.comparables.length, 0);
  assert.equal(notYetComposed.excluded.length, 0, 'a later offer is invisible, not excluded');

  // In force at the as-of instant but not when the offer was composed: the offer has no quote.
  const afterComposition = reduce([offer({ offerId: 'offer:1' })], [turn()], {
    quotes: [{ ...QUOTE, effectiveFrom: '2026-01-13T00:00:00.000Z' }],
  });
  assert.deepEqual(excludedReasons(afterComposition), [['offer:1', 'missing_quote']]);
  assert.equal(afterComposition.quotes.length, 1);

  // A quote the as-of instant does not reach yet is not evidence at all.
  const afterAsOf = reduce([offer({ offerId: 'offer:1' })], [turn()], {
    quotes: [{ ...QUOTE, effectiveFrom: '2026-01-15T00:00:00.000Z' }],
  });
  assert.deepEqual(excludedReasons(afterAsOf), [['offer:1', 'missing_quote']]);
  assert.equal(afterAsOf.quotes.length, 0);
});

test('an unreadable or unfinished follow-up interval is excluded, not counted as silence', () => {
  const withheld = reduce(
    [offer({ offerId: 'offer:3' })],
    [turn({ messageId: OTHER_MESSAGE, text: 'hmm', contentComplete: false })],
  );
  assert.deepEqual(excludedReasons(withheld), [['offer:3', 'follow_up_content_incomplete']]);

  const asked = reduce(
    [offer({ offerId: 'offer:5' })],
    [turn({ messageId: OTHER_MESSAGE, contentComplete: false, text: 'and what is the change fee?' })],
  );
  assert.equal(asked.findings.length, 1);
  assert.equal(asked.findings[0]?.followUpEvidence.messageId, OTHER_MESSAGE);
});

test('the next offer closes the interval before a later question counts', () => {
  const later = offer({
    offerId: 'offer:next',
    composedAt: '2026-01-12T09:20:00.000Z',
    delivery: deliveredAt('2026-01-12T09:21:00.000Z', { offerId: 'offer:next' }),
  });
  const reduction = reduce(
    [offer({ offerId: 'offer:first' }), later],
    [turn({ issuedAt: '2026-01-12T09:40:00.000Z' })],
  );

  assert.deepEqual(
    reduction.comparables.map((entry) => [entry.offerId, entry.followUp]),
    [
      ['offer:first', 'none'],
      ['offer:next', 'fee_question'],
    ],
  );
  assert.equal(reduction.findings.length, 1, 'the question belongs to the offer that closed the interval');
  assert.equal(reduction.findings[0]?.offerId, 'offer:next');
});

test('a changed fee binds the quote in force when the offer was composed', () => {
  const laterQuote: FeeQuoteFact = {
    quoteId: 'quote:2',
    caseId: CASE,
    threadId: THREAD,
    bookingId: BOOKING,
    money: { amountMinor: 3000, currency: 'GBP' },
    effectiveFrom: '2026-01-12T12:00:00.000Z',
    revision: 'q2',
  };
  const reduction = reduce([offer({ offerId: 'offer:1' })], [turn()], { quotes: [QUOTE, laterQuote] });

  assert.equal(reduction.findings.length, 1);
  assert.equal(reduction.findings[0]?.quoteId, 'quote:1');
  assert.equal(reduction.findings[0]?.amountMinor, 2500, 'the later fee does not rewrite the earlier offer');
  assert.equal(reduction.findings[0]?.currency, 'GBP');

  // An offer composed after the change binds the new quote, and only that one.
  const newer = reduce(
    [
      offer({
        offerId: 'offer:2',
        composedAt: '2026-01-12T12:30:00.000Z',
        quoteId: 'quote:2',
        delivery: deliveredAt('2026-01-12T12:31:00.000Z', { offerId: 'offer:2' }),
      }),
    ],
    [turn({ issuedAt: '2026-01-12T13:00:00.000Z' })],
    { quotes: [QUOTE, laterQuote] },
  );
  assert.equal(newer.findings[0]?.quoteId, 'quote:2');
  assert.equal(newer.findings[0]?.amountMinor, 3000);
});

test('the visible fee must be the quoted amount, quote and booking', () => {
  const otherAmount = reduce(
    [offer({ offerId: 'offer:1', terms: terms({ quotedFee: { quoteId: 'quote:1', money: { amountMinor: 3000, currency: 'GBP' } } }) })],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherAmount), [['offer:1', 'offer_quote_mismatch']]);
  assert.equal(otherAmount.comparables.length, 0);

  const otherCurrency = reduce(
    [offer({ offerId: 'offer:2', terms: terms({ quotedFee: { quoteId: 'quote:1', money: { amountMinor: 2500, currency: 'EUR' } } }) })],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherCurrency), [['offer:2', 'offer_quote_mismatch']]);

  const otherQuote = reduce(
    [offer({ offerId: 'offer:3', terms: terms({ quotedFee: { quoteId: 'quote:9', money: MONEY } }) })],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherQuote), [['offer:3', 'offer_quote_mismatch']]);

  // The same amount and currency under another quote id is not a binding.
  const quantityOnly = reduce([offer({ offerId: 'offer:4', quoteId: 'quote:9' })], [turn()]);
  assert.deepEqual(excludedReasons(quantityOnly), [['offer:4', 'missing_quote']]);

  const otherBooking = reduce([offer({ offerId: 'offer:5', bookingId: OTHER_BOOKING })], [turn()]);
  assert.deepEqual(excludedReasons(otherBooking), [['offer:5', 'offer_quote_mismatch']]);
});

test('the receipt must prove it delivered this offer, thread and content', () => {
  const otherOffer = reduce(
    [offer({ offerId: 'offer:1', delivery: deliveredAt(DELIVERED_AT, { offerId: 'offer:9' }) })],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherOffer), [['offer:1', 'receipt_mismatch']]);

  const otherThread = reduce(
    [offer({ offerId: 'offer:1', delivery: deliveredAt(DELIVERED_AT, { threadId: OTHER_THREAD }) })],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherThread), [['offer:1', 'receipt_mismatch']]);

  const otherRevision = reduce(
    [offer({ offerId: 'offer:1', delivery: deliveredAt(DELIVERED_AT, { termsVersion: 'v9' }) })],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherRevision), [['offer:1', 'receipt_mismatch']]);

  const otherContent = reduce(
    [
      offer({
        offerId: 'offer:1',
        terms: terms({ contentDigest: 'sha256:aaaa' }),
        delivery: deliveredAt(DELIVERED_AT, { contentDigest: 'sha256:bbbb' }),
      }),
    ],
    [turn()],
  );
  assert.deepEqual(excludedReasons(otherContent), [['offer:1', 'receipt_mismatch']]);

  const matching = reduce(
    [
      offer({
        offerId: 'offer:1',
        terms: terms({ contentDigest: 'sha256:aaaa' }),
        delivery: deliveredAt(DELIVERED_AT, { contentDigest: 'sha256:aaaa', termsVersion: 'v1' }),
      }),
    ],
    [turn()],
  );
  assert.equal(matching.findings.length, 1);
});

test('a non-substantive turn is not a follow-up, and the scope is enforced', () => {
  const duplicate = reduce([offer({ offerId: 'offer:1' })], [turn({ substantive: false })]);
  assert.equal(duplicate.comparables[0]?.followUp, 'none');

  assert.throws(
    () => reduce([offer({ offerId: 'offer:1' })], [turn({ messageId: MESSAGE }), turn({ messageId: MESSAGE })]),
    /appears twice/,
  );

  assert.throws(
    () =>
      reduceFeeDisclosure({
        companyId: COMPANY,
        caseId: CASE,
        subject: SUBJECT,
        taxonomy: taxonomy(),
        feeQuestionTopicId: 'unknown_topic',
        pattern: PATTERN,
        quotes: [QUOTE],
        offers: [],
        turns: [],
        asOf: AS_OF,
      }),
    /has no topic/,
  );

  assert.throws(
    () =>
      reduceFeeDisclosure({
        companyId: COMPANY,
        caseId: OTHER_CASE,
        subject: SUBJECT,
        taxonomy: taxonomy(),
        feeQuestionTopicId: 'move_fee_question',
        pattern: PATTERN,
        quotes: [QUOTE],
        offers: [],
        turns: [],
        asOf: AS_OF,
      }),
    /one case subject/,
  );

  assert.throws(() => reduce([offer({ offerId: 'offer:x', caseId: OTHER_CASE })], []), /belongs to another case/);
  assert.throws(
    () => reduce([offer({ offerId: 'offer:1' })], [], { quotes: [{ ...QUOTE, caseId: OTHER_CASE }] }),
    /belongs to another case/,
  );
});
