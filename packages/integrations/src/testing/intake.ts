import type { InboundMessage } from '@teekirol/shared-types';

import type { InboundIntakeConsumer, IntakeCommit } from '../channels/intake.js';

/**
 * A consumer that really does apply the effect once, in process.
 *
 * It behaves like the store's inbound boundary in the one way that matters here: the item is
 * keyed by its stable `messageId`, so a repeated commit — a provider retry, or a crash between
 * the commit and the intake completion — answers `already_committed` and stores nothing twice.
 * It is what the channel fixtures and the reconstruction tests consume with, so they can assert
 * which messages actually arrived and how many times each one was applied, instead of reading
 * an adapter's transient result array.
 *
 * In memory only: a restart forgets it, and the composition supplies the durable implementation.
 */
export interface InMemoryIntakeConsumer extends InboundIntakeConsumer {
  /** The items committed once, in the order they were first committed. */
  readonly messages: readonly InboundMessage[];
  /** Every commit call in order, including the idempotent repeats. */
  readonly calls: readonly string[];
  /** How many times a commit was attempted for this identity. */
  commitCount(messageId: string): number;
  /** Make the next `times` commits fail, as a downed downstream store would. */
  failNext(error?: Error, times?: number): void;
}

export function createInMemoryIntakeConsumer(): InMemoryIntakeConsumer {
  const byMessageId = new Map<string, InboundMessage>();
  const ordered: InboundMessage[] = [];
  const calls: string[] = [];
  let pendingFailure: { readonly error: Error; remaining: number } | null = null;

  return {
    get messages(): readonly InboundMessage[] {
      return ordered;
    },
    get calls(): readonly string[] {
      return calls;
    },
    commitCount(messageId: string): number {
      return calls.filter((candidate) => candidate === messageId).length;
    },
    failNext(error: Error = new Error('the downstream store is unavailable'), times = 1): void {
      pendingFailure = { error, remaining: Math.max(times, 1) };
    },
    async commitInbound(message: InboundMessage): Promise<IntakeCommit> {
      calls.push(message.messageId);
      if (pendingFailure !== null) {
        pendingFailure.remaining -= 1;
        const failure = pendingFailure.error;
        if (pendingFailure.remaining <= 0) pendingFailure = null;
        throw failure;
      }
      if (byMessageId.has(message.messageId)) return { kind: 'already_committed' };
      byMessageId.set(message.messageId, structuredClone(message));
      ordered.push(structuredClone(message));
      return { kind: 'committed' };
    },
  };
}
