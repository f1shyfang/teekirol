import type { ChatMessageView } from '@teekirol/integrations';

import type { ChatRouteData } from './route.server';

/**
 * The page the browser renders after a submission.
 *
 * Remix answers a `POST` with the action's data beside the loader's revalidated data. The
 * loader alone cannot carry a submission's outcome, so the route reads both and merges them
 * here: field errors, the customer's own text, the idempotency key and the notice belong to
 * the submission, while the conversation itself always comes from the refreshed loader.
 *
 * Three rules keep that merge honest:
 *
 * - Only data from the same conversation is compatible. A submission answered for a session
 *   the browser no longer holds (the session expired and the loader started a new one) says
 *   nothing about the page on screen, so it is dropped rather than attached to a stranger's
 *   conversation.
 * - A notice is only rendered when the conversation does not already say the same thing.
 *   `recordRefusalReply` in the API writes a refused confirmation onto the transcript, so the
 *   same sentence would otherwise appear twice: once as the alert and once as the reply.
 * - The conversation's own verification retry wins whenever the conversation could be read: the
 *   API knows which submission is still answerable, and a healthy page that carries none has
 *   nothing to retry. Only a page whose conversation could not be read keeps the submission's
 *   own opaque retry, so an outage does not cost the customer the scope and the reference that
 *   name the submission they just made. The proof itself is never kept either way: the customer
 *   re-enters the code, and the retry only tells the page which submission it belongs to. The
 *   retry is never taken from another session: the fingerprints above already have to match.
 */
export function resolveChatPage(page: ChatRouteData, submitted: ChatRouteData | null): ChatRouteData {
  if (submitted === null || submitted.sessionFingerprint !== page.sessionFingerprint) return page;
  if (page.lockedCase !== null && submitted.view !== null) return page;

  const notice =
    submitted.notice !== null && !isOnTranscript(submitted.notice.message, page, submitted)
      ? submitted.notice
      : null;
  const retryVerification =
    page.loadError === null
      ? page.retryVerification
      : page.retryVerification ?? submitted.retryVerification;

  return {
    ...page,
    retryMessage: submitted.retryMessage,
    ...(retryVerification === undefined ? {} : { retryVerification }),
    text: submitted.text === '' ? page.text : submitted.text,
    clientMessageId: submitted.clientMessageId,
    errors: submitted.errors,
    notice,
    loadError: submitted.loadError ?? page.loadError,
  };
}

/** True when the concierge already wrote this exact sentence into the conversation. */
function isOnTranscript(text: string, page: ChatRouteData, submitted: ChatRouteData): boolean {
  const wanted = collapse(text);
  const messages: readonly ChatMessageView[] = [...page.transcript, ...submitted.transcript];
  return messages.some((message) => message.role !== 'customer' && collapse(message.text) === wanted);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
