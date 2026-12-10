/**
 * The public-bootstrap readiness gate for the Conversations API.
 *
 * This checkpoint composes the Conversations application services (see `foundation.ts`) but has no
 * Conversations HTTP surface, so no documented operation could be answered. A request to enable the
 * API is refused here, before a listener is opened, with one bounded diagnostic and a nonzero exit.
 * Nothing here reads a credential, a path or a database URL, and nothing it prints can carry one.
 */

/** The one variable this gate reads. Nothing else in the process consults it. */
export const CONVERSATIONS_API_FLAG = 'CONCIERGE_CONVERSATIONS_API_ENABLED';

/** One bounded diagnostic naming exactly which services are still missing. */
const READINESS_DIAGNOSTIC = [
  `${CONVERSATIONS_API_FLAG} requests the Conversations API, which this checkpoint cannot serve:`,
  'no /v1/conversations route is mounted, and programmatic verification, the intake worker that',
  'drains admitted receipts, authorized attached-case reads, handoff and transport are missing.',
  `Unset ${CONVERSATIONS_API_FLAG} (or set it to false) to run the baseline or the fixture pilot unchanged.`,
].join(' ');

export type ConversationsApiGate =
  /** Absent or false: the ordinary baseline/pilot starts exactly as before. */
  | { readonly kind: 'off' }
  /** The request cannot be honoured; `diagnostic` is printed and the process exits nonzero. */
  | { readonly kind: 'refused'; readonly diagnostic: string };

/**
 * Decide the flag once, before anything boots.
 *
 * `true`/`1` requests a surface this checkpoint does not have, and an unrecognised value is one no
 * reader could interpret; both are refused. Only absent, empty or false leaves the ordinary
 * applications alone.
 */
export function readConversationsApiGate(
  env: NodeJS.ProcessEnv = process.env,
): ConversationsApiGate {
  const raw = env[CONVERSATIONS_API_FLAG]?.trim() ?? '';
  if (raw === '' || raw === 'false' || raw === '0') return { kind: 'off' };
  if (raw === 'true' || raw === '1') return { kind: 'refused', diagnostic: READINESS_DIAGNOSTIC };
  return {
    kind: 'refused',
    diagnostic: `${CONVERSATIONS_API_FLAG} must be true or false: this checkpoint refuses the Conversations API in every case, so an unrecognised value cannot be read as either.`,
  };
}
