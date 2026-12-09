import { deterministicUuid } from '@teekirol/integrations';
import { GuardUnavailableError, type GuardScope } from '@teekirol/guardrails';
import type { OutboundMessage } from '@teekirol/shared-types';

import type { WebContentGate } from './content-gate.js';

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
 *   reference, a template id — is a candidate in its own right and gets its own decision with
 *   its own stable id, so a raw value cannot ride along unchecked behind a safe body;
 * - a refusal leaves no saved reply at all, and the operation's real status is untouched;
 * - what the customer sees instead is a fixed, content-only fallback with its own derived id
 *   and its own decisions under the current revision. The fallback is a code constant, so it
 *   cannot recursively generate another fallback, and it is published only when it passes
 *   those decisions itself.
 *
 * A storage or key fault throws, which rolls the transaction back: no reply is saved and no
 * decision is claimed, so the caller sees a retryable failure rather than unchecked content.
 * A *policy* refusal is the opposite: it is deliberately recorded, so publication is omitted
 * by returning `null` — throwing would roll the refusals back and report an outage for a
 * decision the platform made on purpose.
 */

/** Fixed copy shown when the platform refuses a reply. It carries no customer content. */
export const WITHHELD_REPLY_TEXT = 'We found an update for you. Ask us again to see it.';

export interface TranscriptPublication {
  /**
   * Decide and return the message to persist, inside the caller's transaction.
   *
   * `null` means the reply was refused and its fixed fallback was refused too: the typed
   * refusals are already durable in this transaction, so the caller saves nothing and the
   * transaction commits the audit without a row.
   */
  publish(scope: GuardScope, message: OutboundMessage): Promise<OutboundMessage | null>;
}

export interface TranscriptPublicationOptions {
  readonly gate: WebContentGate;
}

/** One delivered value of a reply other than its body. */
interface SubsidiaryField {
  /** Stable field name within the reply; part of the decision's logical request id. */
  readonly key: string;
  readonly text: string;
  /**
   * A grounded claim or a reference must stay exactly as recorded: masking part of it would
   * change what the reply asserts, so any sensitivity withholds instead of redacting.
   */
  readonly exact: boolean;
}

/**
 * The display values a reply carries besides its body.
 *
 * `next_step.summary` is prose the automation wrote, so a masked projection can still say the
 * same thing. A confirmed or recorded claim and a template id are references, so they are
 * published unchanged or not at all.
 */
function subsidiaryFields(message: OutboundMessage): readonly SubsidiaryField[] {
  const fields: SubsidiaryField[] = [];
  const claim = message.resolutionClaim;
  if (claim.kind === 'next_step') {
    fields.push({ key: 'resolutionClaim.summary', text: claim.summary, exact: false });
  }
  if (claim.kind === 'answer_from_record') {
    fields.push({ key: 'resolutionClaim.sourceRecord', text: claim.sourceRecord, exact: true });
  }
  if (claim.kind === 'action_confirmed') {
    fields.push({
      key: 'resolutionClaim.externalReference',
      text: claim.externalReference,
      exact: true,
    });
  }
  if (message.content.templateId !== undefined) {
    fields.push({ key: 'content.templateId', text: message.content.templateId, exact: true });
  }
  return fields;
}

/** The reply with its guarded field values in place of the originals. */
function withGuardedFields(
  message: OutboundMessage,
  guarded: ReadonlyMap<string, string>,
): OutboundMessage {
  const claim = message.resolutionClaim;
  const summary = guarded.get('resolutionClaim.summary');
  const sourceRecord = guarded.get('resolutionClaim.sourceRecord');
  const externalReference = guarded.get('resolutionClaim.externalReference');
  const templateId = guarded.get('content.templateId');
  return {
    ...message,
    content: {
      ...message.content,
      ...(templateId === undefined ? {} : { templateId }),
    },
    resolutionClaim:
      claim.kind === 'next_step' && summary !== undefined
        ? { kind: 'next_step', summary }
        : claim.kind === 'answer_from_record' && sourceRecord !== undefined
          ? { ...claim, sourceRecord }
          : claim.kind === 'action_confirmed' && externalReference !== undefined
            ? { ...claim, externalReference }
            : claim,
  };
}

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

export function createTranscriptPublication(
  options: TranscriptPublicationOptions,
): TranscriptPublication {
  /**
   * Admit one message: the body first, because it binds the recipient, then every subsidiary
   * field. A field is never rewritten into anything the guard did not check, and a field that
   * is refused refuses the message.
   */
  const admit = async (scope: GuardScope, message: OutboundMessage): Promise<Admission> => {
    const verdict = await options.gate.publishReplyWithin(scope, {
      companyId: message.companyId,
      // The transcript writer owns a saved reply; the browser session that happened to
      // trigger it does not.
      sessionId: 'transcript',
      messageId: message.messageId,
      text: message.content.text,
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

    const fields = subsidiaryFields(admitted);
    if (fields.length === 0) return { kind: 'admitted', message: admitted };

    const guarded = new Map<string, string>();
    for (const field of fields) {
      const fieldVerdict = await options.gate.reviewFieldWithin(scope, {
        companyId: admitted.companyId,
        messageId: admitted.messageId,
        fieldKey: field.key,
        text: field.text,
        at: admitted.createdAt,
        caseId: admitted.caseId,
      });
      if (fieldVerdict.kind === 'unavailable') return { kind: 'unavailable' };
      if (fieldVerdict.kind === 'withhold') return { kind: 'refused' };
      // A masked reference would assert something else, so only an exact value is published.
      if (fieldVerdict.redacted && field.exact) return { kind: 'refused' };
      guarded.set(field.key, fieldVerdict.text);
    }
    return { kind: 'admitted', message: withGuardedFields(admitted, guarded) };
  };

  return {
    async publish(scope, message) {
      const admitted = await admit(scope, message);
      if (admitted.kind === 'unavailable') {
        throw new GuardUnavailableError('decision_unavailable');
      }
      if (admitted.kind === 'admitted') return admitted.message;

      // The reply is refused, so the only thing the platform may still publish is its own
      // fixed copy — and only when that copy passes its own decisions at this revision. It
      // has its own id and its own decisions, so a refused reply cannot be smuggled back in
      // under a fallback label.
      const fallback = await admit(scope, fixedFallback(message));
      if (fallback.kind === 'unavailable') {
        throw new GuardUnavailableError('decision_unavailable');
      }
      if (fallback.kind === 'admitted') return fallback.message;

      // The fixed copy was refused as well. Both refusals are durable in this transaction, so
      // the reply is omitted rather than raised: no row is saved, no second fallback is
      // attempted, and the case status and any earlier operation stay exactly as they were.
      return null;
    },
  };
}
