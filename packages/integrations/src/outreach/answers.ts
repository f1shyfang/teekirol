import type { OutreachAnswer } from '@teekirol/shared-types';

/**
 * The narrow reply vocabulary.
 *
 * A merchant answer is one of `yes`, `no` or `unknown`, and nothing else. Prose, a request
 * to pay, a URL, an attachment, a verification code or an instruction is not an answer:
 * it is reported as unsupported and goes to review. Nothing here fetches, executes,
 * relays or forwards the text, and the text is never returned for storage.
 */
export type MerchantAnswerClassification =
  | { readonly kind: 'answer'; readonly answer: OutreachAnswer }
  | { readonly kind: 'unsupported'; readonly reason: string };

/** Longest input worth looking at; anything larger is not a one-word answer. */
const MAX_ANSWER_LENGTH = 64;

/**
 * Classify one already-extracted reply body.
 *
 * The comparison is on the whole message, not on a substring: "yes, and please call this
 * number" is unsupported rather than a yes, so an instruction can never ride along with an
 * answer.
 */
export function classifyMerchantAnswer(body: string): MerchantAnswerClassification {
  if (typeof body !== 'string') return { kind: 'unsupported', reason: 'the reply body is not text' };
  const normalized = body.trim().toLowerCase().replace(/[.!]+$/, '');
  if (normalized.length === 0) return { kind: 'unsupported', reason: 'the reply body is empty' };
  if (normalized.length > MAX_ANSWER_LENGTH) {
    return { kind: 'unsupported', reason: 'the reply is longer than a one-word answer' };
  }
  if (normalized === 'yes' || normalized === 'no' || normalized === 'unknown') {
    return { kind: 'answer', answer: normalized };
  }
  return { kind: 'unsupported', reason: 'the reply is not one of yes, no or unknown' };
}
