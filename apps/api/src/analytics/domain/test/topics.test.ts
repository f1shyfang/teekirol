import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeAnalyticsText, topicAssignmentSchema } from '@teekirol/shared-types';

import { classifyTicketTopic, type TopicTurnFacts } from '../topics.js';
import { CASE, COMPANY, MESSAGE, OTHER_MESSAGE, SUBJECT, taxonomy } from './support.js';

/**
 * Literal topic assignment: one primary driver, or an explicit non-answer.
 */

function turn(overrides: Partial<TopicTurnFacts> = {}): TopicTurnFacts {
  return {
    messageId: MESSAGE,
    sequence: 1,
    issuedAt: '2026-01-12T09:00:00.000Z',
    author: 'customer',
    text: 'how much to move my booking',
    contentComplete: true,
    ...overrides,
  };
}

function classify(turns: readonly TopicTurnFacts[], overrides: Record<string, unknown> = {}) {
  return classifyTicketTopic({
    companyId: COMPANY,
    subject: SUBJECT,
    taxonomy: taxonomy(),
    rulesVersion: '1.0.0',
    language: 'en',
    asOf: '2026-01-12T12:00:00.000Z',
    turns,
    ...overrides,
  });
}

test('normalisation matches a full-width, mixed-case phrase and cites the original span', () => {
  const text = 'ＨＯＷ   MUCH to Move?';
  const result = classify([turn({ text })]);
  assert.equal(result.state, 'assigned');
  assert.equal(result.primaryTopicId, 'move_fee_question');
  assert.equal(result.reasonForContactMessageId, MESSAGE);
  assert.equal(result.candidates.length, 1);

  const span = result.candidates[0]?.span;
  assert.ok(span !== undefined);
  const cited = text.slice(span.start, span.end);
  assert.equal(normalizeAnalyticsText(cited).normalized, 'how much to move');
  assert.equal(result.evidence[0]?.source, 'case_message');
  assert.deepEqual(result.evidence[0]?.span, { start: span.start, end: span.end, unit: 'utf16' });
});

test('one message matching two topics is ambiguous, not resolved by order', () => {
  const result = classify([turn({ text: 'how much to move, and which times are open?' })]);
  assert.equal(result.state, 'ambiguous');
  assert.equal(result.unknownReason, 'phrase_ambiguity');
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.topicId),
    ['move_fee_question', 'booking_availability'],
  );
  assert.equal(result.primaryTopicId, undefined);
});

test('no match is unknown and no customer material is insufficient', () => {
  const unknown = classify([turn({ text: 'please call me back' })]);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.unknownReason, 'no_phrase_matched');

  const noCustomerTurn = classify([turn({ author: 'automation', text: 'how much to move' })]);
  assert.equal(noCustomerTurn.state, 'insufficient');
  assert.equal(noCustomerTurn.unknownReason, 'insufficient_material');

  const blank = classify([turn({ text: '   \n\t ' })]);
  assert.equal(blank.state, 'insufficient');
});

test('a withheld segment cannot prove the absence of a phrase', () => {
  const result = classify([turn({ text: 'hello there', contentComplete: false })]);
  assert.equal(result.state, 'insufficient');
  assert.equal(result.unknownReason, 'insufficient_material');
});

test('an unsupported language is unknown rather than guessed', () => {
  const result = classify([turn({ text: 'combien pour déplacer' })], { language: 'fr' });
  assert.equal(result.state, 'unknown');
  assert.equal(result.unknownReason, 'outside_supported_language');
});

test('later turns are secondary labels and stay outside the primary total', () => {
  const result = classify([
    turn({ text: 'how much to move my booking' }),
    turn({
      messageId: OTHER_MESSAGE,
      sequence: 2,
      text: 'also, which times are open on Friday?',
      issuedAt: '2026-01-12T09:10:00.000Z',
    }),
  ]);
  assert.equal(result.state, 'assigned');
  assert.equal(result.primaryTopicId, 'move_fee_question');
  assert.deepEqual(result.secondaryTopicIds, ['booking_availability']);
  assert.deepEqual(JSON.parse(JSON.stringify(result.candidates)), [
    {
      topicId: 'move_fee_question',
      phrase: 'how much to move',
      span: { start: 0, end: 16 },
    },
  ]);
});

test('repeated phrases of one topic are one candidate with one original citation', () => {
  const text = 'move fee: how much to move?';
  const result = classify([turn({ text })]);

  assert.equal(result.state, 'assigned');
  assert.equal(result.primaryTopicId, 'move_fee_question');
  // One topic is one candidate: its earliest phrase stands for the topic, in original offsets.
  assert.deepEqual(JSON.parse(JSON.stringify(result.candidates)), [
    { topicId: 'move_fee_question', phrase: 'move fee', span: { start: 0, end: 8 } },
  ]);
  assert.equal(text.slice(0, 8), 'move fee');
  // The citation is the collapsed candidate's span, still bound to its case and message.
  assert.deepEqual(JSON.parse(JSON.stringify(result.evidence)), [
    {
      source: 'case_message',
      sourceId: MESSAGE,
      sourceVersion: '2026-01-12T09:00:00.000Z',
      caseId: CASE,
      messageId: MESSAGE,
      span: { start: 0, end: 8, unit: 'utf16' },
    },
  ]);
});

test('full-width repeated phrases cite their own pre-normalisation offsets', () => {
  const text = 'ＭＯＶＥ ＦＥＥ： how much to move?';
  const result = classify([turn({ text })]);

  assert.equal(result.state, 'assigned');
  assert.equal(result.candidates.length, 1);
  const span = result.candidates[0]?.span;
  assert.ok(span !== undefined);
  assert.equal(text.slice(span.start, span.end), 'ＭＯＶＥ ＦＥＥ');
  assert.deepEqual(result.evidence[0]?.span, { start: span.start, end: span.end, unit: 'utf16' });
});

test('a tie means two distinct topics, each collapsed to its own candidate', () => {
  const result = classify([turn({ text: 'move fee, and which times are open?' })]);

  assert.equal(result.state, 'ambiguous');
  assert.equal(result.unknownReason, 'phrase_ambiguity');
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.topicId),
    ['move_fee_question', 'booking_availability'],
  );
  assert.equal(result.candidates.length, 2);
  assert.equal(result.primaryTopicId, undefined);
  assert.deepEqual(result.evidence, []);
});

test('an unreadable customer turn abstains when nothing matched and decides nothing otherwise', () => {
  const withheld = turn({
    messageId: OTHER_MESSAGE,
    sequence: 2,
    issuedAt: '2026-01-12T09:05:00.000Z',
    text: '',
    contentComplete: false,
  });

  const unmatched = classify([turn({ text: 'I need the booking moved but I am not sure of the date.' }), withheld]);
  assert.equal(unmatched.state, 'insufficient');
  assert.equal(unmatched.unknownReason, 'insufficient_material');
  assert.equal(unmatched.primaryTopicId, undefined);
  assert.deepEqual(unmatched.candidates, []);
  assert.deepEqual(unmatched.evidence, []);

  // Positive evidence in a readable turn still decides the ticket.
  const matched = classify([turn({ text: 'how much to move my booking' }), withheld]);
  assert.equal(matched.state, 'assigned');
  assert.equal(matched.primaryTopicId, 'move_fee_question');
  assert.equal(matched.reasonForContactMessageId, MESSAGE);
});

test('the same turns in any arrival order give one assignment and one digest', () => {
  const first = turn({ text: 'how much to move my booking' });
  const second = turn({
    messageId: OTHER_MESSAGE,
    sequence: 2,
    text: 'which times are open?',
    issuedAt: '2026-01-12T09:10:00.000Z',
  });

  const ordered = classify([first, second]);
  const shuffled = classify([second, first]);
  assert.deepEqual(shuffled, ordered);
  assert.equal(shuffled.inputDigest, ordered.inputDigest);
});

test('a provisional subject may cite only its own message', () => {
  const provisional = { kind: 'provisional' as const, companyId: COMPANY, messageId: MESSAGE };
  const result = classify([turn()], { subject: provisional });
  assert.equal(result.state, 'assigned');
  assert.equal(result.evidence[0]?.caseId, undefined);
  assert.equal(result.evidence[0]?.messageId, MESSAGE);

  assert.throws(
    () =>
      classifyTicketTopic({
        companyId: COMPANY,
        subject: provisional,
        taxonomy: taxonomy(),
        rulesVersion: '1.0.0',
        language: 'en',
        asOf: '2026-01-12T12:00:00.000Z',
        turns: [turn({ messageId: OTHER_MESSAGE })],
      }),
    /may cite only message/,
  );
});

test('the assignment result carries the pin and the record validates', () => {
  const result = classify([turn()]);
  const record = topicAssignmentSchema.parse({
    companyId: COMPANY,
    assignmentId: '12121212-1212-4212-8212-121212121212',
    subject: SUBJECT,
    generation: 1,
    revision: 1,
    definitions: {
      taxonomyId: result.taxonomyId,
      taxonomyVersion: result.taxonomyVersion,
      taxonomyDigest: result.taxonomyDigest,
    },
    rulesVersion: result.rulesVersion,
    inputDigest: result.inputDigest,
    state: result.state,
    primaryTopicId: result.primaryTopicId,
    candidates: [...result.candidates],
    assignedAt: result.asOf,
    createdAt: result.asOf,
  });
  assert.equal(record.state, 'assigned');
  assert.equal(record.primaryTopicId, 'move_fee_question');

  const unknown = classify([turn({ text: 'nothing to see' })]);
  const unknownRecord = topicAssignmentSchema.parse({
    companyId: COMPANY,
    assignmentId: '13131313-1313-4313-8313-131313131313',
    subject: { kind: 'case', companyId: COMPANY, caseId: CASE },
    generation: 1,
    revision: 1,
    definitions: { taxonomyId: unknown.taxonomyId, taxonomyVersion: unknown.taxonomyVersion },
    rulesVersion: unknown.rulesVersion,
    inputDigest: unknown.inputDigest,
    state: unknown.state,
    unknownReason: unknown.unknownReason,
    candidates: [],
    assignedAt: unknown.asOf,
    createdAt: unknown.asOf,
  });
  assert.equal(unknownRecord.state, 'unknown');
});
