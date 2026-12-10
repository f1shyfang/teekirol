/**
 * The public-bootstrap readiness gate for the Conversations API.
 *
 * This checkpoint composes the Conversations application services (see `foundation.ts`) and, when a
 * composition opts into it explicitly, the fixture-only issuance lifecycle that claims one provider
 * call, activates the challenge and publishes its single verification prompt. The surface is still
 * short of what a public operation needs and no route is mounted, so a request to enable the API is
 * refused here, before a listener is opened, with one bounded diagnostic and a nonzero exit.
 *
 * The diagnostic is precise about what exists and what does not: it names the prepared intent, the
 * fixture-only issuance, activation and prompt, and then the operations no public endpoint could be
 * answered without — proof submission, settlement, authorized attached-case projection, handoff and
 * transport. Nothing here reads a credential, a path or a database URL, and nothing it prints can
 * carry one.
 */

/** The one variable this gate reads. Nothing else in the process consults it. */
export const CONVERSATIONS_API_FLAG = 'CONCIERGE_CONVERSATIONS_API_ENABLED';

/** One bounded diagnostic naming exactly what exists and which services are still missing. */
const READINESS_DIAGNOSTIC = [
  `${CONVERSATIONS_API_FLAG} requests the Conversations API, which this checkpoint cannot serve:`,
  'no /v1/conversations route is mounted. The local work pass drains an admitted turn through the',
  'first-case bind and commits one prepared issuance intent. When a composition explicitly opts',
  'into the local fixture issuance, the lifecycle pass then claims that intent, makes the one',
  'fixture provider call under its committed issue key, activates the pending verification, stores',
  'the protected handle and holds this exact inbound message, and publishes one fixed verification',
  'prompt through Guardrails — fixture only, with no external transport. Proof submission and',
  'settlement, authorized attached-case reads, handoff and transport are missing, so no request can',
  'be answered yet.',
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
