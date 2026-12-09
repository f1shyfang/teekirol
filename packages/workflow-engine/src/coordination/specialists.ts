/**
 * Deterministic specialist handlers and the reply handle.
 *
 * These are the two least-privilege specialists of the first slice. They are pure
 * functions of the projection they receive: no directory, no network, no transcript, no
 * case mutation. A model-generated specialist, if one is introduced later, must return
 * the same shapes and pass the same validation in the coordinator.
 */
import { OUTREACH_MESSAGE_SUBJECT, OUTREACH_QUESTION, parametersDigest, type OutreachAnswer } from '@teekirol/shared-types';

import type {
  CoordinationIdSource,
  EvidenceSpecialistPort,
  EvidenceTaskProjection,
  OutreachSpecialistPort,
  OutreachTaskProjection,
} from './ports.js';

const ANSWER_VALUES: readonly OutreachAnswer[] = ['yes', 'no', 'unknown'];
const REFERENCE = /^[A-Za-z0-9_.:-]{3,120}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/**
 * The digest stored for a reply handle. Only this value is persisted; the handle itself
 * is carried in the reply address and matched again when the merchant replies.
 */
export function outreachReplyHandleDigest(handle: string): string {
  return parametersDigest({ replyHandle: handle });
}

/**
 * A fresh opaque per-contact reply handle.
 *
 * Two UUIDs without dashes: unguessable, unique per run, and inside the reference
 * alphabet so it can carry no customer data. A caller that needs determinism in a test
 * injects its own id source.
 */
export function createOutreachReplyHandle(ids: CoordinationIdSource): string {
  return `${ids.uuid().replace(/-/g, '')}${ids.uuid().replace(/-/g, '')}`;
}

/**
 * The outreach specialist: approve the exact request or refuse it.
 *
 * It refuses anything outside the frozen template: another step, another capability, a
 * question that is not the exact generic question, a missing destination reference, a
 * malformed digest or a spent attempt budget.
 */
export function createFixtureOutreachSpecialist(): OutreachSpecialistPort {
  return {
    async requestSend(projection: OutreachTaskProjection) {
      if (projection.capability !== 'outreach.send') {
        return { kind: 'refused' as const, reason: 'the task does not carry the outreach capability' };
      }
      if (projection.stepKey !== 'contact-merchant') {
        return { kind: 'refused' as const, reason: 'the task is not the contact step of the frozen template' };
      }
      if (projection.subject !== OUTREACH_MESSAGE_SUBJECT) {
        return { kind: 'refused' as const, reason: 'the subject is not the approved fixed subject' };
      }
      if (projection.question !== OUTREACH_QUESTION.text) {
        return { kind: 'refused' as const, reason: 'the question is not the approved generic question' };
      }
      if (projection.questionId !== OUTREACH_QUESTION.questionId || projection.questionVersion !== OUTREACH_QUESTION.version) {
        return { kind: 'refused' as const, reason: 'the question version is not the approved version' };
      }
      for (const reference of [
        projection.directoryId,
        projection.directoryVersion,
        projection.merchantRef,
        projection.merchantPrincipalRef,
        projection.destinationRef,
      ]) {
        if (!REFERENCE.test(reference)) {
          return { kind: 'refused' as const, reason: 'the projection carries a malformed reference' };
        }
      }
      if (!DIGEST.test(projection.consentDigest)) {
        return { kind: 'refused' as const, reason: 'the projection carries no approved consent digest' };
      }
      if (projection.attemptsRemaining < 1) {
        return { kind: 'refused' as const, reason: 'the bounded attempt budget is spent' };
      }
      return { kind: 'approved' as const };
    },
  };
}

/**
 * The evidence specialist: report the enumerated answer it was handed.
 *
 * The adapter has already narrowed the provider payload, so this handler only confirms
 * the vocabulary and the attribution it was given. Anything else is ambiguity, which the
 * coordinator turns into review rather than a guess.
 */
export function createFixtureEvidenceSpecialist(): EvidenceSpecialistPort {
  return {
    async interpret(projection: EvidenceTaskProjection) {
      if (projection.capability !== 'evidence.interpret') {
        return { kind: 'ambiguous' as const, reason: 'the task does not carry the evidence capability' };
      }
      if (projection.stepKey !== 'interpret-reply') {
        return { kind: 'ambiguous' as const, reason: 'the task is not the join step of the frozen template' };
      }
      if (!ANSWER_VALUES.includes(projection.answer)) {
        return { kind: 'ambiguous' as const, reason: 'the reply is not one of the allowed answer values' };
      }
      for (const reference of [projection.merchantRef, projection.directoryVersion]) {
        if (!REFERENCE.test(reference)) {
          return { kind: 'ambiguous' as const, reason: 'the evidence carries a malformed attribution' };
        }
      }
      return { kind: 'answer' as const, answer: projection.answer };
    },
  };
}
