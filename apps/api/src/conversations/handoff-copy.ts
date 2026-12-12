/**
 * The app's own fixed answers to a customer's request for a person.
 *
 * A `request_handoff` draft is a typed outcome, not copy: the model's text is never an
 * acknowledgement of a transfer. The one sentence a customer reads is chosen by the queue row the
 * request actually left, so the copy states only what that row is — waiting, taken up, being worked,
 * or the case's one transfer already over. None of them names the item, its status, an operator, a
 * case or an instant, and a queue state this list does not describe answers `null` so the caller
 * omits the reply instead of claiming something the row does not say.
 *
 * It is one module because two callers answer the same intake: the held turn's final reply on the
 * proof path, and an ordinary verified follow-up turn. Neither may drift from the other or type its
 * own sentence over the row.
 */
import type { ConversationHandoffOutcome } from '../handoffs/handoff-intake.service.js';

/** The queue item this transaction left is still waiting for an operator. */
export const HANDOFF_REQUESTED_REPLY = 'Your request for an adviser is in the queue.';
/** An operator has taken the request up. */
export const HANDOFF_ACCEPTED_REPLY = 'An adviser has your request.';
/** An operator is working the request. */
export const HANDOFF_IN_PROGRESS_REPLY = 'An adviser is reviewing your request.';
/** This case's one transfer has already ended. */
export const HANDOFF_ENDED_REPLY = 'This adviser request has ended.';

/**
 * The fixed sentence that answers the queue item this transaction holds, or null for a queue state
 * this path does not write.
 *
 * The row decides the copy and the copy states only what the row is. A model's own words are never
 * substituted for it, and a state this list does not describe is answered with `null` rather than
 * with a claim nobody wrote.
 */
export function handoffReplyCopy(handoff: ConversationHandoffOutcome): string | null {
  if (handoff.kind === 'closed') return HANDOFF_ENDED_REPLY;
  switch (handoff.status) {
    case 'requested':
      return HANDOFF_REQUESTED_REPLY;
    case 'accepted':
      return HANDOFF_ACCEPTED_REPLY;
    case 'in_progress':
      return HANDOFF_IN_PROGRESS_REPLY;
    default:
      return null;
  }
}
