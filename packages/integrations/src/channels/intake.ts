import type { DeliveryOutcome, InboundMessage } from '@teekirol/shared-types';

/**
 * The downstream consumer of one admitted inbound item.
 *
 * A channel adapter decides and checkpoints a delivery before anything downstream reads it, so
 * the checkpoint is the durable handoff: the admitted body, the restricted routing it was
 * admitted for and the downstream message identity, all written in the intake transaction. The
 * adapter then hands that item to this port and records the intake as finished *only after* the
 * consumer answers, which is the whole point: a completed intake must mean the message is
 * somewhere durable, not that an in-process result array once held it.
 *
 * Two consequences the implementation owns:
 *
 * - `commitInbound` is idempotent for `message.messageId`. A crash between the commit and the
 *   intake completion is resumed by running it again, so a second call for the same identity
 *   must not apply the effect twice; it answers `already_committed` and the intake completes.
 * - The consumer is not asked to share the guard's transaction. It may own its own store and
 *   its own transaction, exactly as {@link createRepositoryIntakeConsumer} adapts the shared
 *   `recordInbound` boundary, because the stable message identity — not the transaction — is
 *   what makes the repeat harmless.
 *
 * A channel composed without a consumer cannot record the intake as finished: the item stays
 * pending in the checkpoint, so every provider retry returns the same admitted item instead of
 * discarding it. Nothing is lost and nothing is acknowledged as consumed when it is not.
 */
export interface InboundIntakeConsumer {
  /**
   * Commit one admitted item durably, keyed by its stable `messageId`.
   *
   * A rejection means the item is *not* durable: the intake stays pending and the channel
   * answers with a retryable failure so the provider resends.
   */
  commitInbound(message: InboundMessage): Promise<IntakeCommit>;
}

export type IntakeCommit =
  /** The item is now durable downstream. */
  | { readonly kind: 'committed' }
  /** The same stable message identity is already stored: nothing was applied twice. */
  | { readonly kind: 'already_committed' };

/**
 * Adapt the shared `recordInbound` boundary into the consumer port.
 *
 * The store's inbound boundary already decides a delivery's fate by a unique key and appends
 * the message idempotently, and it reports exactly the two outcomes this port needs: an
 * `accepted` record is the first commit and a `duplicate` record is the same item committed
 * before. Wrapping that existing boundary is what lets the normal store be the real consumer
 * without a second persistence contract.
 */
export function createRepositoryIntakeConsumer(repository: {
  recordInbound(message: InboundMessage): Promise<DeliveryOutcome>;
}): InboundIntakeConsumer {
  return {
    async commitInbound(message: InboundMessage): Promise<IntakeCommit> {
      const outcome = await repository.recordInbound(message);
      // The acknowledgement has to describe *this* item. An identity that differs is another
      // delivery's receipt — an unscoped row, or one belonging to a different conversation — so
      // this item is not durable downstream: it is a fault, and the intake stays pending.
      if (outcome.messageId !== message.messageId) {
        throw new Error('the inbound store acknowledged a different message identity');
      }
      return outcome.kind === 'accepted' ? { kind: 'committed' } : { kind: 'already_committed' };
    },
  };
}
