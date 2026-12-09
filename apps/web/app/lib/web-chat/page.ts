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
 * Two rules keep that merge honest:
 *
 * - Only data from the same conversation is compatible. A submission answered for a session
 *   the browser no longer holds (the session expired and the loader started a new one) says
 *   nothing about the page on screen, so it is dropped rather than attached to a stranger's
 *   conversation.
 * - A notice is only rendered when the conversation does not already say the same thing.
 *   `recordRefusalReply` in the API writes a refused confirmation onto the transcript, so the
 *   same sentence would otherwise appear twice: once as the alert and once as the reply.
 *
 * The same rule carries the retry of a verification whose outcome is unknown: it belongs to the
 * submission for one session and is only used while that conversation is on screen, so a retry
 * never outlives the loader refresh that answers it. The refreshed view may already say the check
 * passed or that the service is unavailable, so the retry is kept either way and the route decides
 * what to render.
 */
export function resolveChatPage(page: ChatRouteData, submitted: ChatRouteData | null): ChatRouteData {
  if (submitted === null || submitted.sessionFingerprint !== page.sessionFingerprint) return page;
  if (page.lockedCase !== null && submitted.view !== null) return page;

  const notice =
    submitted.notice !== null && !isOnTranscript(submitted.notice.message, page, submitted)
      ? submitted.notice
      : null;

  return {
    ...page,
    retryMessage: submitted.retryMessage,
    ...(submitted.retryVerification === undefined ? {} : { retryVerification: submitted.retryVerification }),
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
