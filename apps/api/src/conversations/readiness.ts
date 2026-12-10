/**
 * The public-bootstrap readiness gate for the Conversations API.
 *
 * This checkpoint composes the Conversations application services (see `foundation.ts`), and the
 * composition's maintenance cadence drives the local work pass, but the surface is still short of
 * what a public operation needs and no route is mounted. A request to enable the API is refused
 * here, before a listener is opened, with one bounded diagnostic and a nonzero exit.
 *
 * The diagnostic is precise about how far the worker goes and what is still missing: it says the
 * pass exists and what it prepares, and names the prerequisites no operation could be answered
 * without. Nothing here reads a credential, a path or a database URL, and nothing it prints can
 * carry one.
 */

/** The one variable this gate reads. Nothing else in the process consults it. */
export const CONVERSATIONS_API_FLAG = 'CONCIERGE_CONVERSATIONS_API_ENABLED';

/** One bounded diagnostic naming exactly what exists and which services are still missing. */
const READINESS_DIAGNOSTIC = [
  `${CONVERSATIONS_API_FLAG} requests the Conversations API, which this checkpoint cannot serve:`,
  'no /v1/conversations route is mounted. The local work pass is present only through preparation',
  '— it drains an admitted turn through the first-case bind and commits one prepared issuance',
  'intent — and it stops there, because contacting a verification provider with independent',
  'durable acceptance and read-only lookup by its issue key is not available. Proof submission,',
  'authorized attached-case reads, handoff and transport are missing as well.',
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
