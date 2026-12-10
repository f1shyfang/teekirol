import { deterministicUuid } from '@teekirol/integrations';
import {
  GuardUnavailableError,
  outboundProjectionFields,
  withProjectedFields,
  type GuardScope,
} from '@teekirol/guardrails';
import type { OutboundMessage, OutboundProducer } from '@teekirol/shared-types';

import type {
  OutboundPublicationInput,
  OutboundVerdict,
  WebContentGate,
} from './content-gate.js';

/**
 * The guarded transcript writer.
 *
 * For web chat the saved transcript *is* the delivery: once an outbound row exists, the
 * customer can read it. A gate that only ran in the controller would therefore be too late,
 * because the gateway persists the reply before the controller sees it. This writer is
 * injected into the message repository, so the publication decision is taken inside the same
 * transaction as the row it admits:
 *
 * - the body decision records the exact text, the reply's subject case and the route;
 * - every other value the reply delivers — a next-step summary, a record label, an external
 *   reference, a template id — is part of that same preparation: the complete field list from
 *   the shared projection module is frozen before the decision, decided with the body, bound in
 *   the keyed candidate and stored with the outbox projection, so a raw value cannot ride along
 *   unchecked behind a safe body and no claim part is resolved after the decision was taken;
 * - the saved reply is reconstructed from the decided body and those stored values only, so a
 *   member the decision never decided has no authority;
 * - a refusal leaves no saved reply at all, and the operation's real status is untouched;
 * - what the customer sees instead is a fixed, content-only fallback with its own derived id
 *   and its own decisions under the current revision. The fallback is a code constant, so it
 *   cannot recursively generate another fallback, and it is published only when it passes
 *   those decisions itself;
 * - the decision is reported with the origin of the row the caller is about to store, because
 *   the platform's own receipt must not be recorded as if the caller had written it: the
 *   operation, slot, reference and step a refused reply declared do not describe that copy.
 *
 * A storage or key fault throws, which rolls the transaction back: no reply is saved and no
 * decision is claimed, so the caller sees a retryable failure rather than unchecked content.
 * A *policy* refusal is the opposite: it is deliberately recorded, so publication is omitted
 * by returning `null` — throwing would roll the refusals back and report an outage for a
 * decision the platform made on purpose.
 *
 * The development gateway keeps its conversation rows in memory rather than in the guard's
 * store, so it uses the same admission through `createStandaloneReplyPublication`. That path
 * opens the decision in its own transaction instead of sharing one, and every other rule —
 * the reply scope, the complete projection, the exactness rule and the fixed fallback — is the
 * same, so a simulated transcript cannot publish what the durable one would refuse.
 */

/** Fixed copy shown when the platform refuses a reply. It carries no customer content. */
export const WITHHELD_REPLY_TEXT = 'We found an update for you. Ask us again to see it.';

/**
 * What the writer actually published, with the origin of the row the caller stores.
 *
 * A caller that only shows the result cannot tell an admitted reply from the platform's own
 * fixed copy, but the caller that stores the row must: the admitted reply is the caller's
 * message as the decision admitted or sanitized it, while the fixed copy was written by the
 * platform and carries nothing any caller declared about an operation. `omitted` is a policy
 * outcome, not a fault: both refusals are durable and no row is saved.
 */
export type TranscriptReplyPublication =
  | {
      readonly kind: 'admitted';
      /** The caller's reply, as the body and projection decisions admitted it. */
      readonly origin: 'original';
      readonly message: OutboundMessage;
    }
  | {
      readonly kind: 'admitted';
      /** The platform's own fixed receipt, which no caller-written fact belongs to. */
      readonly origin: 'fallback';
      readonly message: OutboundMessage;
    }
  | { readonly kind: 'omitted' };

/** The public answer: the row to save, or nothing. */
function publishedMessage(published: TranscriptReplyPublication): OutboundMessage | null {
  return published.kind === 'admitted' ? published.message : null;
}

export interface TranscriptPublication {
  /**
   * Decide and return the message to persist, inside the caller's transaction.
   *
   * `null` means the reply was refused and its fixed fallback was refused too: the typed
   * refusals are already durable in this transaction, so the caller saves nothing and the
   * transaction commits the audit without a row.
   */
  publish(scope: GuardScope, message: OutboundMessage): Promise<OutboundMessage | null>;
  /**
   * The same decision, reported with the origin of the row the caller stores.
   *
   * A repository writes the producer's facts beside the admitted row, so it has to know which
   * row it is about to keep. `publish` and its `null` answer stay the public shape for every
   * caller that only shows the result.
   */
  publishWithOrigin(
    scope: GuardScope,
    message: OutboundMessage,
  ): Promise<TranscriptReplyPublication>;
}

/** The same publication for a caller whose rows live outside the guard's store. */
export interface StandaloneReplyPublication {
  /** Decide and return the reply to keep, or `null` when nothing may be published. */
  publish(message: OutboundMessage): Promise<OutboundMessage | null>;
}

export interface TranscriptPublicationOptions {
  readonly gate: WebContentGate;
}

export interface StandaloneReplyPublicationOptions {
  readonly gate: Pick<WebContentGate, 'publishReply'>;
}

/**
 * The fields a reply carries besides its body come from the shared projection module, so this
 * writer and the standalone send helper in the transport package check the same set with the
 * same exactness rule. A reference or template identity the guard would have to mask is a
 * refusal in both, never a partly substituted claim.
 */

/** The platform's own fixed reply, derived from the refused message so a retry names it. */
function fixedFallback(message: OutboundMessage): OutboundMessage {
  return {
    ...message,
    messageId: deterministicUuid(`transcript-fallback:${message.messageId}`),
    content: { kind: 'text', text: WITHHELD_REPLY_TEXT },
    resolutionClaim: { kind: 'next_step', summary: WITHHELD_REPLY_TEXT },
  };
}

/**
 * Whether one message may be saved, decided inside the caller's transaction.
 *
 * `refused` means at least one candidate was blocked and the block is recorded. `unavailable`
 * means the ledger or the key could not be used: nothing was decided, so the caller must not
 * treat the message as refused either.
 */
type Admission =
  | { readonly kind: 'admitted'; readonly message: OutboundMessage }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unavailable' };

/**
 * Where one reply's decisions are recorded.
 *
 * The transcript writer passes a closure over its own transaction; the development gateway
 * passes the gate's own-transaction method. Nothing else differs between them.
 */
interface ReplyDeciders {
  publishReply(input: OutboundPublicationInput): Promise<OutboundVerdict>;
}

/**
 * Admit one message: the complete projection in a single preparation decision.
 *
 * The field list comes from the shared projection module and is frozen before the decision, so
 * the body, the claim's discriminator, its members and a template id bind to one evaluation and
 * one stored set of values. The saved reply is then reconstructed from the decided body and
 * those stored values only: a member the decision did not decide has no authority, and a value
 * the shared claim contract rejects refuses the reply rather than being typed into a claim.
 */
async function admitReply(
  deciders: ReplyDeciders,
  message: OutboundMessage,
): Promise<Admission> {
  const verdict = await deciders.publishReply({
    companyId: message.companyId,
    // The transcript writer owns a saved reply; the browser session that happened to
    // trigger it does not.
    sessionId: 'transcript',
    messageId: message.messageId,
    text: message.content.text,
    projectionFields: outboundProjectionFields(message),
    to: message.to,
    createdAt: message.createdAt,
    caseId: message.caseId,
  });
  if (verdict.kind === 'unavailable') return { kind: 'unavailable' };
  if (verdict.kind === 'withhold') return { kind: 'refused' };

  // The decision covers the exact projection it admitted, so the saved body is that
  // projection and not the raw text.
  const admitted: OutboundMessage = {
    ...message,
    content: { ...message.content, text: verdict.text },
  };

  // The claim is rebuilt from the decided values alone, discriminator included. A projection
  // the decision did not store is missing authority, so nothing is published from the caller's
  // own copy of a member.
  const decided = new Map<string, string>(Object.entries(verdict.values ?? {}));
  const projected = withProjectedFields(admitted, decided);
  if (projected.kind === 'refused') return { kind: 'refused' };
  return { kind: 'admitted', message: projected.message };
}

/**
 * Decide the reply, or its fixed fallback.
 *
 * `unavailable` is raised, because nothing was decided and the caller must not treat the
 * message as either published or refused.
 */
async function publishReply(
  deciders: ReplyDeciders,
  message: OutboundMessage,
): Promise<TranscriptReplyPublication> {
  const admitted = await admitReply(deciders, message);
  if (admitted.kind === 'unavailable') {
    throw new GuardUnavailableError('decision_unavailable');
  }
  if (admitted.kind === 'admitted') {
    return { kind: 'admitted', origin: 'original', message: admitted.message };
  }

  // The reply is refused, so the only thing the platform may still publish is its own
  // fixed copy — and only when that copy passes its own decisions at this revision. It
  // has its own id and its own decisions, so a refused reply cannot be smuggled back in
  // under a fallback label.
  const fallback = await admitReply(deciders, fixedFallback(message));
  if (fallback.kind === 'unavailable') {
    throw new GuardUnavailableError('decision_unavailable');
  }
  if (fallback.kind === 'admitted') {
    return { kind: 'admitted', origin: 'fallback', message: fallback.message };
  }

  // The fixed copy was refused as well. Both refusals are durable, so the reply is omitted
  // rather than raised: no row is saved, no second fallback is attempted, and the operation
  // status stays exactly as it was.
  return { kind: 'omitted' };
}

/**
 * The producer facts that may be stored beside the row that was actually published.
 *
 * The reply a caller handed in is not always the row the guard admitted. A refusal publishes the
 * platform's own fixed receipt instead, and that receipt was written by the platform: its only
 * independently true fact is that author, so the caller's operation, its slot, the reference it
 * read and the step it expected are all dropped rather than carried onto copy they do not
 * describe. The caller stores that receipt under its own id, and the repository's capture derives
 * the claim digest and the issuance clock from the stored row.
 *
 * An admitted original is stored exactly as the caller declared it. The guarded projection
 * already requires the claim's discriminator, operation id, reason and external reference to be
 * exact, so an original that was admitted names the operation its producer observed; substituting
 * a weaker producer here would only hide an internally inconsistent original from the strict
 * validation that decides whether the row may be stored at all.
 */
export function storedProducer(
  published: Extract<TranscriptReplyPublication, { readonly kind: 'admitted' }>,
  declared: OutboundProducer | undefined,
): OutboundProducer | undefined {
  return published.origin === 'fallback' ? { authorKind: 'system' } : declared;
}

export function createTranscriptPublication(
  options: TranscriptPublicationOptions,
): TranscriptPublication {
  const decide = (scope: GuardScope, message: OutboundMessage) =>
    publishReply(
      {
        publishReply: (input) => options.gate.publishReplyWithin(scope, input),
      },
      message,
    );
  return {
    publish: async (scope, message) => publishedMessage(await decide(scope, message)),
    publishWithOrigin: decide,
  };
}

export function createStandaloneReplyPublication(
  options: StandaloneReplyPublicationOptions,
): StandaloneReplyPublication {
  return {
    publish: async (message) => {
      try {
        return publishedMessage(
          await publishReply(
            {
              publishReply: (input) => options.gate.publishReply(input),
            },
            message,
          ),
        );
      } catch (error) {
        // A simulated transcript has no durable transaction to roll back. A reply nobody could
        // decide is therefore withheld exactly like a refused one, and the caller keeps the
        // status it already had rather than showing content the guard never checked.
        if (error instanceof GuardUnavailableError) return null;
        throw error;
      }
    },
  };
}
