import type { ConciergeTransactionScope, IssuanceIntent } from '@teekirol/db';
import { CONTRACT_VERSION } from '@teekirol/shared-types';

import { utcIso } from './outcomes.js';

/**
 * The one terminal withholding of an exact issuance intent, shared by every caller that ends one.
 *
 * Two callers reach this today and they end a challenge for different reasons: the typed proof
 * settlement closes a `locked` or `expired` submission, and retention closes a challenge whose own
 * recovery window has ended before any answer arrived. Both must write the same facts together
 * or not at all — the intent terminated at exactly the stage and generation it was read in, one
 * opaque withdrawal in the audit, the held link and pending record of the `active` challenge it
 * actually held, the exact occupied turn of that message, and the held continuation of that exact
 * `(C, M, H)` retired so no effect is left waiting under a challenge that has ended — so the rule
 * lives here once instead of being restated by each caller.
 *
 * What is deliberately *not* here is the reason. A caller decides whether the challenge may end at
 * all (the settlement's verdict, the receipt's deadline) and supplies the deterministic, content-free
 * event id its own domain derives. This function decides only the terminal stage, which is the same
 * rule for both: `expired` is honest at or after the intent's own deadline, and before it the
 * challenge ended for another reason and is retired as `unavailable`. Nothing here contacts a
 * provider, extends a deadline, records a verdict, publishes a prompt or grants any continuation.
 */
export interface TerminalWithholdingInput {
  /** The exact intent the caller locked, in the stage it was read in. */
  readonly intent: IssuanceIntent;
  /** The deterministic, content-free id of this withdrawal's one audit event. */
  readonly eventId: string;
  /** The instant the withdrawal is written at, sampled by the caller under its own lock. */
  readonly at: Date;
}

export interface TerminalWithholdingResult {
  /** The terminal stage the intent reached, or would have reached had it been live. */
  readonly terminal: 'expired' | 'unavailable';
  /** True when the intent was already terminal: another pass committed this withholding. */
  readonly alreadyTerminal: boolean;
  /** Whether the exact occupied turn of this message was released here. */
  readonly releasedTurn: boolean;
  /**
   * Whether the held continuation of exactly this `(C, M, H)` was still queued and was retired here.
   */
  readonly retiredContinuation: boolean;
}

/**
 * Close one exact challenge: terminate, audit, release the held link and the occupied turn.
 *
 * A stage or generation that moved under the caller's lock throws `TerminalWithholdingRollback`, so
 * a settlement or a retirement never commits without the withdrawal it promised. An intent this
 * transaction finds already terminal writes nothing for the intent itself — that is the withholding
 * another pass already committed — and still retires the held continuation of its own admission,
 * because the caller is about to spend the admission it belongs to. A `prepared` or `contacting`
 * intent holds no link or record, so only the slot is released for it.
 */
export async function withholdTerminalIntent(
  tx: ConciergeTransactionScope,
  input: TerminalWithholdingInput,
): Promise<TerminalWithholdingResult> {
  const { intent, at } = input;
  const terminal: 'expired' | 'unavailable' =
    at.getTime() >= intent.expiresAt.getTime() ? 'expired' : 'unavailable';

  // The held continuation of exactly this `(C, M, H)`, retired here and now.
  //
  // A continuation only ever runs under the challenge and the admission it was queued for, and both
  // callers end that challenge: the submission's own settlement closes it with a terminal verdict,
  // and retention closes it because the recovery window of its receipt has ended and the admission is
  // about to be spent. A `queued` row left behind would be an actionable effect nothing could ever
  // run or read again — the continuation scan only offers a row whose receipt is still accepted and
  // whose conversation is still live — so it is retired in this same commit, by its own
  // `queued -> retired` compare-and-set, exactly once. This is deliberately asked before the stage is
  // judged: an intent another pass already terminated still leaves the continuation of its own
  // admission here, and the row it moves is not one the admission's history depends on. What the
  // completion recorded is not touched at all — the verified verdict, the grant instant and the
  // completion's own state stay exactly the history they are.
  const retired = await tx.proof.retireContinuation({
    companyId: intent.companyId,
    conversationId: intent.conversationId,
    clientMessageId: intent.clientMessageId,
    challengeAlias: intent.challengeAlias,
    at,
  });
  const retiredContinuation = retired !== null;

  if (intent.state !== 'prepared' && intent.state !== 'contacting' && intent.state !== 'active') {
    return { terminal, alreadyTerminal: true, releasedTurn: false, retiredContinuation };
  }

  const ended = await tx.issuance.terminate({
    companyId: intent.companyId,
    intentId: intent.intentId,
    expectedGeneration: intent.generation,
    expectedState: intent.state,
    state: terminal,
    at,
  });
  if (ended.kind !== 'advanced') {
    // The row this transaction locked is no longer the stage it read: nothing may claim the
    // settlement or the retirement without its withholding.
    throw new TerminalWithholdingRollback();
  }

  await tx.audit.append({
    contractVersion: CONTRACT_VERSION,
    eventId: input.eventId,
    companyId: intent.companyId,
    caseId: intent.caseId,
    occurredAt: utcIso(at),
    kind: 'verification_withheld',
    details: { terminal },
  });

  if (intent.state === 'active') {
    // The link and the record belong to an active challenge: the hold of exactly this message is
    // cleared before the turn it occupied is released, and the record is retired only while it is
    // still the one waiting. A record that already ended — a locked challenge's own locked one, a
    // success — is left exactly as it stands.
    await tx.issuance.clearHeld({
      companyId: intent.companyId,
      conversationId: intent.conversationId,
      clientMessageId: intent.clientMessageId,
      caseId: intent.caseId,
      verificationId: intent.verificationId,
    });
    const record = await tx.verifications.findById(intent.companyId, intent.verificationId);
    if (record !== null && record.status === 'pending') {
      await tx.verifications.settle({
        companyId: intent.companyId,
        verificationId: intent.verificationId,
        expectedStatus: 'pending',
        status: terminal === 'expired' ? 'expired' : 'abandoned',
        ...(terminal === 'expired' ? { failureReason: 'expired' as const } : {}),
        completedAt: utcIso(at),
      });
    }
  }

  // The occupied turn of exactly this message, released in the same commit as the withholding.
  const releasedTurn = await tx.issuance.releaseTurn({
    companyId: intent.companyId,
    conversationId: intent.conversationId,
    clientMessageId: intent.clientMessageId,
  });

  return { terminal, alreadyTerminal: false, releasedTurn, retiredContinuation };
}

/**
 * The terminal settlement could not write its own withholding.
 *
 * The withdrawal, the released turn and the verdict are one commit: a settlement that cannot close
 * the turn it ended rolls back rather than committing half of it, and the bodyless retry repairs both
 * halves from the same counted slot.
 */
export class TerminalWithholdingRollback extends Error {
  constructor() {
    super('the terminal proof settlement could not withhold its own turn');
    this.name = 'TerminalWithholdingRollback';
  }
}
