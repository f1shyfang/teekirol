import type { ChatSession } from '@teekirol/integrations';
import { isVerifiedParticipant, type ServiceCase } from '@teekirol/shared-types';
import type { OutreachAuthorityPort } from '@teekirol/workflow-engine/coordination';

import type { VerificationRecord } from '../cases/ports.js';
import { sessionBindingFor } from './hmac.js';

/**
 * The customer-authority port the coordinator re-reads before a send.
 *
 * The gateway's `resolveCoordinationContext` is the source of a customer action: it resumes
 * the session, authorises the case for the requested permission and returns the case, actor
 * and scoped verification. This port is the *second* read, at dispatch time, and it does not
 * trust the values the action carried:
 *
 * - the durable chat session is looked up again and its binding recomputed, so a grant whose
 *   session has since been replaced, duplicated or detached no longer authorises a send;
 * - that session's address must still be a verified channel of the case, and the record the
 *   grant names must have been started from that same address, so another conversation
 *   cannot spend a grant recorded on this case. The channel link keeps the first challenge
 *   id across renewals, so it proves the address was verified; which challenge proves the
 *   renewed identity is read from the record itself;
 * - the case is read again, company-scoped, and must still be the open case the grant names,
 *   carrying the grant's own verification id, so an older open grant stays bound to the
 *   verification it was granted under and a renewal does not silently re-authorise it;
 * - the scoped verification is read again and must still be succeeded, not expired, owned by
 *   the same actor, bound to this case, and scoped to this case's booking: the booking
 *   resource, the workflow and the update action the case is about, not just a status.
 *
 * Only a one-way binding is ever compared or stored; the browser's bearer token and the raw
 * session id are not part of any record.
 */
export interface OutreachAuthorityOptions {
  readonly companyId: string;
  readonly cases: { readCase(companyId: string, caseId: string): Promise<ServiceCase | null> };
  readonly verifications: { find(companyId: string, verificationId: string): Promise<VerificationRecord | null> };
  readonly sessions: { forCase(caseId: string): Promise<readonly ChatSession[]> };
}

const CLOSED_CASE_STATUSES = new Set(['closed', 'resolved']);

/** The workflow and action a booking case carries, and the scope its verification must name. */
const BOOKING_WORKFLOW = 'update_booking' as const;
const BOOKING_RESOURCE = 'booking' as const;
const BOOKING_ACTION = 'booking.update' as const;

/** The booking this case is about, when the case names one. */
function bookingIdOf(serviceCase: ServiceCase): string | null {
  const details = serviceCase.request.details as Record<string, unknown> | undefined;
  const value = details?.bookingId;
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * True when this session's address is a verified channel of the case.
 *
 * A case is only linked to a channel through a completed scoped verification, but the link
 * is written once and keeps the first challenge id across renewals, while the verified
 * participant is advanced to the newest challenge. So the link proves that the address was
 * verified for this case, not that the challenge the grant names is the one that linked it;
 * the record the grant names is what proves the current challenge, and it must have been
 * started from this same address.
 */
function verifiedChannelOf(serviceCase: ServiceCase, session: ChatSession): boolean {
  const sameAddress = (entry: {
    readonly channelAddress: { readonly channel: string; readonly address: string };
  }): boolean => entry.channelAddress.channel === 'web_chat' && entry.channelAddress.address === session.address;
  return (
    serviceCase.participants.some((participant) => sameAddress(participant) && isVerifiedParticipant(participant)) ||
    serviceCase.linkedChannels.some(sameAddress)
  );
}

export function createOutreachAuthority(options: OutreachAuthorityOptions): OutreachAuthorityPort {
  const notVerified = (reason: string): { kind: 'not_verified'; reason: string } => ({
    kind: 'not_verified',
    reason,
  });

  return {
    async current(input) {
      if (input.companyId !== options.companyId) {
        return notVerified('the request names another company');
      }
      if (input.sessionBinding === '' || input.actorId === '' || input.verificationId === '') {
        return notVerified('the grant names no usable principal');
      }

      // 1. The durable session binding, recomputed from the stored sessions of this case.
      const sessions = await options.sessions.forCase(input.caseId);
      const bound = sessions.filter(
        (session) =>
          session.companyId === options.companyId &&
          session.sessionId !== '' &&
          sessionBindingFor(session.sessionId) === input.sessionBinding,
      );
      if (bound.length !== 1) {
        return notVerified('the conversation that granted this is no longer bound to the case');
      }
      const session = bound[0];
      if (session === undefined) {
        return notVerified('the conversation that granted this is no longer bound to the case');
      }

      // 2. The case as it is now.
      const serviceCase = await options.cases.readCase(options.companyId, input.caseId);
      if (serviceCase === null) return notVerified('the case is not in this company');
      if (CLOSED_CASE_STATUSES.has(serviceCase.status)) {
        return notVerified('the case is finished');
      }
      if (serviceCase.verification.verificationId !== input.verificationId) {
        return notVerified('the case carries a different current verification');
      }

      // 3. That conversation is a verified channel of this case.
      if (!verifiedChannelOf(serviceCase, session)) {
        return notVerified('this conversation is not a verified channel of the case');
      }

      // 4. The case is the booking case an outreach send may be about.
      if (serviceCase.workflow !== BOOKING_WORKFLOW) {
        return notVerified('the case is not a booking change');
      }

      // 5. The scoped verification, company-scoped, as it is now.
      const record = await options.verifications.find(options.companyId, input.verificationId);
      if (record === null) return notVerified('the verification is not in this company');
      const verification = record.verification;
      // The record was issued from one conversation: a challenge started elsewhere is not
      // continuity for this address, whatever the case's first link says.
      if (record.channelAddress.channel !== 'web_chat' || record.channelAddress.address !== session.address) {
        return notVerified('the verification was not started from this conversation');
      }
      if (verification.companyId !== options.companyId) {
        return notVerified('the verification belongs to another company');
      }
      if (verification.caseId !== input.caseId) {
        return notVerified('the verification does not cover this case');
      }
      if (verification.subjectActorId !== input.actorId) {
        return notVerified('the verification belongs to another customer');
      }
      if (verification.status !== 'succeeded' || verification.completedAt === undefined) {
        return notVerified('the verification is not complete');
      }
      if (verification.level === 'contact_evidence') {
        return notVerified('contact evidence alone authorises nothing');
      }

      // 6. The scope covers this case's booking, not just any succeeded verification.
      if (verification.workflow !== BOOKING_WORKFLOW) {
        return notVerified('the verification covers another workflow');
      }
      if (verification.scope.resourceType !== BOOKING_RESOURCE) {
        return notVerified('the verification covers another kind of record');
      }
      if (!verification.scope.actions.includes(BOOKING_ACTION)) {
        return notVerified('the verification does not cover a booking change');
      }
      const bookingId = bookingIdOf(serviceCase);
      if (bookingId !== null && verification.scope.resourceId !== bookingId) {
        return notVerified('the verification covers another booking');
      }

      const expiresAt = Date.parse(verification.expiresAt);
      const now = Date.parse(input.now);
      if (!Number.isFinite(expiresAt) || !Number.isFinite(now) || now >= expiresAt) {
        return notVerified('the verification expired');
      }

      return { kind: 'verified' };
    },
  };
}
