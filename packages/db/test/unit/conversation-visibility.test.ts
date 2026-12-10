/**
 * Unit checks for the transcript index that need no database.
 *
 * The relation's own guarantees are checked by the migration and its trigger against a real
 * PostgreSQL database. What is left here is the part this package decides in TypeScript: the four
 * proven role/provenance pairs, the page-size bound, and the way a seek answers one row beyond the
 * page so a caller learns whether a successor exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_TRANSCRIPT_PAGE,
  MIN_TRANSCRIPT_PAGE,
  TRANSCRIPT_PROVENANCES,
  assembleTranscriptPage,
  isStampedTranscriptPair,
  isTranscriptPageSize,
  type TranscriptMember,
} from '../../src/repositories/conversation-visibility.js';

function member(sequence: number): TranscriptMember {
  return {
    sequence: BigInt(sequence),
    messageId: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    caseId: '11111111-1111-4111-8111-111111111111',
    role: 'customer',
    provenance: 'receipt_linked_inbound',
    createdAt: new Date('2026-03-04T02:20:00.000Z'),
  };
}

test('exactly the four proven role and provenance pairs are stamped', () => {
  assert.deepEqual(TRANSCRIPT_PROVENANCES.customer, ['receipt_linked_inbound']);
  assert.deepEqual([...TRANSCRIPT_PROVENANCES.assistant].sort(), ['issued_prompt', 'model_reply']);
  assert.deepEqual(TRANSCRIPT_PROVENANCES.adviser, ['operator_reply']);
  assert.deepEqual(Object.keys(TRANSCRIPT_PROVENANCES).sort(), ['adviser', 'assistant', 'customer']);
});

test('a crossed or unknown pair is refused, never stored as a role nobody proved', () => {
  assert.equal(isStampedTranscriptPair('customer', 'receipt_linked_inbound'), true);
  assert.equal(isStampedTranscriptPair('assistant', 'issued_prompt'), true);
  assert.equal(isStampedTranscriptPair('assistant', 'model_reply'), true);
  assert.equal(isStampedTranscriptPair('adviser', 'operator_reply'), true);

  // Each of these is a real pairing mistake, not a formatting difference.
  assert.equal(isStampedTranscriptPair('customer', 'issued_prompt'), false);
  assert.equal(isStampedTranscriptPair('customer', 'model_reply'), false);
  assert.equal(isStampedTranscriptPair('assistant', 'operator_reply'), false);
  assert.equal(isStampedTranscriptPair('adviser', 'receipt_linked_inbound'), false);
  assert.equal(isStampedTranscriptPair('assistant', 'customer'), false);
  assert.equal(isStampedTranscriptPair('', ''), false);
  assert.equal(isStampedTranscriptPair('operator', 'operator_reply'), false);
});

test('a page size is a positive integer within its bound', () => {
  assert.equal(isTranscriptPageSize(MIN_TRANSCRIPT_PAGE), true);
  assert.equal(isTranscriptPageSize(MAX_TRANSCRIPT_PAGE), true);
  assert.equal(isTranscriptPageSize(37), true);
  assert.equal(isTranscriptPageSize(0), false);
  assert.equal(isTranscriptPageSize(-1), false);
  assert.equal(isTranscriptPageSize(MAX_TRANSCRIPT_PAGE + 1), false);
  assert.equal(isTranscriptPageSize(2.5), false);
  assert.equal(isTranscriptPageSize(Number.NaN), false);
});

test('a seek one row beyond the page reports the successor it found', () => {
  // The read asks for one row more than the page, so a full page with a successor is told apart from
  // a page that ends exactly at the last member.
  const full = assembleTranscriptPage([member(1), member(2), member(3)], 2);
  assert.deepEqual(
    full.members.map((entry) => entry.sequence),
    [1n, 2n],
  );
  assert.equal(full.hasMore, true);

  const exact = assembleTranscriptPage([member(1), member(2)], 2);
  assert.equal(exact.members.length, 2);
  assert.equal(exact.hasMore, false);

  const short = assembleTranscriptPage([member(1)], 2);
  assert.equal(short.members.length, 1);
  assert.equal(short.hasMore, false);

  const empty = assembleTranscriptPage([], 2);
  assert.deepEqual(empty, { members: [], hasMore: false });
});

test('a member keeps the committed position and no content', () => {
  const [entry] = assembleTranscriptPage([member(7)], 5).members;
  assert.equal(entry.sequence, 7n);
  assert.deepEqual(Object.keys(entry).sort(), [
    'caseId',
    'createdAt',
    'messageId',
    'provenance',
    'role',
    'sequence',
  ]);
});
