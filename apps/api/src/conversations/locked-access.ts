import type {
  ConversationScope,
  IntakeConversation,
  IntakeKid,
  IntakePrincipal,
} from '@teekirol/db';

import { conversationFailure, type ConversationFailure } from './outcomes.js';
import { intersectScopes } from './scopes.js';

/**
 * The refusals a credential and a conversation still owe after their row locks were taken.
 *
 * Both are decided on the rows the lock read and on the instant read beside them, so a call that
 * waited for the lock can neither answer nor replay on a grant or a retention window that has
 * already ended. The intake and the read stage share them because one order applies to both: a
 * `401`/`403` for the grant precedes the `404` a resource would answer, and a conversation past its
 * deadline is absent however live its credential is.
 */

/** A retired principal, a revoked or expired kid, or a required scope the locked rows lost. */
export function lockedGrantRefusal(
  principal: IntakePrincipal,
  kid: IntakeKid,
  required: ConversationScope,
  at: Date,
): ConversationFailure | null {
  if (principal.retiredAt !== null) {
    return conversationFailure('invalid_credential', 'principal_retired');
  }
  if (kid.revokedAt !== null) return conversationFailure('invalid_credential', 'kid_revoked');
  if (kid.expiresAt !== null && kid.expiresAt.getTime() <= at.getTime()) {
    return conversationFailure('invalid_credential', 'kid_expired');
  }
  // Effective scopes are recomputed here: the pre-transaction set is only a filter, never the
  // authority for the operation the lock protects.
  if (!intersectScopes(principal.scopeCeiling, kid.scopes).includes(required)) {
    return conversationFailure('insufficient_scope', 'missing_scope');
  }
  return null;
}

/** A conversation past its retention deadline is no resource: tombstones stay, nothing is live. */
export function lockedConversationRefusal(
  conversation: IntakeConversation,
  at: Date,
): ConversationFailure | null {
  if (conversation.retiredAt !== null || conversation.retireAt.getTime() <= at.getTime()) {
    return conversationFailure('not_found', 'conversation_not_found');
  }
  return null;
}
