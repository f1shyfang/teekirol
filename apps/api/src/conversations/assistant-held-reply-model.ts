/**
 * The real local assistant, as one held turn's model.
 *
 * The held-turn seam takes a port: one already-proved `HeldTurnView` in, one bounded draft out. This
 * module is that port over the deterministic assistant service this repository already runs — not the
 * legacy `/v1/turns` endpoint, which accepts an actor, a case, a proposal and live booking facts and can
 * propose a write, but the small read-only handler beside it, on its own signed stage.
 *
 * Four deliberate choices:
 *
 *  * **The view is picked field by field.** The request is built by naming each of the seven view fields,
 *    so a field added to the view later cannot travel to the service by accident. Nothing else is sent:
 *    no raw case, no handoff, no sender, no proposal, no operation, no provider fact, no proof, no grant
 *    and no credential.
 *  * **The tenant is the adapter's own argument.** A view names a conversation and its message but never a
 *    company, so the private scope this adapter signs is supplied here, outside the view, and validated as
 *    an exact lower-case UUID before anything is sent. The service refuses a body whose tenant is not the
 *    one its signature names, so the two cannot disagree.
 *  * **Only a usable draft comes back.** A body that is blank, over the seam's bound or not well-formed
 *    Unicode is a rejection, not something to trim: the caller pauses the continuation instead of having a
 *    broken answer withheld terminally, and nothing is ever padded into a transcript.
 *  * **Nothing here decides publication.** The port holds no store, no scope, no gateway and no writer. A
 *    `request_handoff` draft is carried as the typed outcome it is: the model's own text is never the
 *    acknowledgement, and the caller answers with its own fixed copy about the queue item it wrote.
 */
import { isWellFormedUnicode } from '@teekirol/guardrails';

import type {
  AssistantHeldReplyRequest,
  AssistantHeldReplyResult,
} from '../concierge/assistant.js';
import {
  HELD_REPLY_CHANNEL,
  HELD_REPLY_MAX_UNITS,
  type HeldReplyDraft,
  type HeldReplyModelPort,
  type HeldTurnView,
} from './held-reply.js';

/**
 * The one call this adapter makes.
 *
 * It is an interface rather than the concrete client so a test can supply its own: the adapter's own
 * decisions — which fields travel, which scope is signed and what a usable draft is — are what is being
 * proved, and none of them needs a socket.
 */
export interface AssistantHeldReplyTransport {
  heldReply(request: AssistantHeldReplyRequest): Promise<AssistantHeldReplyResult>;
}

/** The shortest spelling of a company scope: a lower-case UUID and nothing else. */
const COMPANY_SCOPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface AssistantHeldReplyModelOptions {
  readonly assistant: AssistantHeldReplyTransport;
  /**
   * The private company scope this adapter's signed requests are bound to.
   *
   * It is carried here, outside `HeldTurnView`, because a view must never be able to name a tenant. A
   * composition validates it against its own bound company before composing this adapter, and a blank or
   * malformed value is refused here as well rather than signed.
   */
  readonly companyId: string | null | undefined;
}

/**
 * The held-turn model over the local assistant's read-only handler.
 *
 * Throws before anything is sent when the private scope it would sign is not an exact company id: an
 * adapter that cannot name the tenant it signs is misconfigured, not a model that is temporarily down.
 */
export function createAssistantHeldReplyModel(
  options: AssistantHeldReplyModelOptions,
): HeldReplyModelPort {
  const companyId = options.companyId ?? '';
  if (!COMPANY_SCOPE.test(companyId)) {
    throw new TypeError(
      'the assistant held reply needs the private company scope it signs: an exact lower-case company id',
    );
  }
  const assistant = options.assistant;

  return {
    async draft(view: HeldTurnView): Promise<HeldReplyDraft> {
      if (view.channel !== HELD_REPLY_CHANNEL) {
        throw new TypeError('the assistant held reply serves one channel and this view is not on it');
      }
      // Every field is named, one by one: the view is the allowlist and this is the one place it is
      // copied, so a field this adapter does not name cannot reach the service.
      const request: AssistantHeldReplyRequest = {
        contractVersion: '1.0',
        companyId,
        channel: view.channel,
        caseId: view.caseId,
        conversationId: view.conversationId,
        messageId: view.messageId,
        requestedAt: view.requestedAt,
        text: view.text,
        requestSummary: view.requestSummary,
      };
      return draftFrom(await assistant.heldReply(request));
    },
  };
}

/**
 * The draft one response becomes, or a rejection when it cannot be published as it stands.
 *
 * A rejection is deliberate: the caller pauses the continuation for a pass that can draft, rather than
 * treating a service that answered badly as a terminally withheld turn.
 */
function draftFrom(result: AssistantHeldReplyResult): HeldReplyDraft {
  const text = result.text;
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('the assistant returned no draft text');
  }
  if (text.length > HELD_REPLY_MAX_UNITS) {
    throw new Error('the assistant returned a draft past the reply bound');
  }
  if (!isWellFormedUnicode(text)) {
    throw new Error('the assistant returned a draft that is not well-formed Unicode');
  }
  return { kind: result.kind, text };
}
