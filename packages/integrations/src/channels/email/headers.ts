import type { EmailCallbackRequest } from './ports.js';

/**
 * Header handling for provider callbacks and outbound replies.
 *
 * Two rules drive this module: a header value is untrusted input that must never carry a
 * line break into a transmitted message, and a Message-ID is only usable for threading
 * when it has the RFC 5322 shape.
 */

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
/** `<local@domain>` with no whitespace, angle-bracket or control characters inside. */
const MESSAGE_ID_PATTERN = /^<[^<>\s@\u0000-\u001f]{1,128}@[^<>\s@\u0000-\u001f]{1,255}>$/;
const MAX_SUBJECT_LENGTH = 180;

/** Reads a header case-insensitively, joining repeated fields with a comma. */
export function readHeader(request: EmailCallbackRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.trim().toLowerCase() !== wanted || value === undefined) continue;
    const trimmed = headerValueToString(value).trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function headerValueToString(value: string | readonly string[]): string {
  return typeof value === 'string' ? value : value.join(',');
}

/** True when the value contains a character that would split a header field. */
export function hasUnsafeHeaderCharacters(value: string): boolean {
  return CONTROL_CHARACTERS.test(value);
}

/**
 * Removes line breaks and other control characters from text that is going into a header,
 * then collapses the whitespace left behind.
 */
export function sanitiseHeaderValue(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** True when `value` is a usable RFC 5322 Message-ID. */
export function isMessageId(value: string): boolean {
  return MESSAGE_ID_PATTERN.test(value);
}

/** The domain part of a Message-ID, lowercased, or null when it has none. */
export function messageIdDomain(value: string): string | null {
  if (!isMessageId(value)) return null;
  const at = value.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = value.slice(at + 1, value.length - 1).trim().toLowerCase();
  return domain.length === 0 ? null : domain;
}

/**
 * True when a threading identifier may be retained for one mailbox.
 *
 * A reference is threading authority only when it is a well-formed Message-ID *and* it belongs to
 * a domain this mailbox threads: its own, or one the deployment sends its own mail from. An
 * identifier from anywhere else is caller-supplied text about someone else's mail system, so it
 * is dropped rather than carried into a handoff as if it described this conversation.
 */
export function isMailboxScopedMessageId(value: string, domains: readonly string[]): boolean {
  const domain = messageIdDomain(value);
  if (domain === null) return false;
  return domains.some((candidate) => candidate.toLowerCase() === domain);
}

/**
 * Splits a `References`-style header into Message-IDs. Anything that is not a valid
 * Message-ID is dropped and counted, never partially parsed.
 */
export function parseMessageIds(value: string | undefined, limit = 32): { valid: string[]; rejected: string[] } {
  if (value === undefined) return { valid: [], rejected: [] };
  const valid: string[] = [];
  const rejected: string[] = [];
  for (const candidate of value.split(/[\s,]+/)) {
    if (candidate.length === 0) continue;
    if (isMessageId(candidate)) {
      if (valid.length < limit) valid.push(candidate);
    } else if (rejected.length < limit) {
      rejected.push(candidate);
    }
  }
  return { valid, rejected };
}

/**
 * The complete rendered reply subject, before the header cap.
 *
 * Existing reply prefixes are collapsed and control characters are removed, and the reply
 * prefix is added. This is the whole candidate a reply proposes, and it is what the platform
 * guard measures: the capped header below is a lossy projection of it, so a decision taken on
 * the projection alone would never see the part the cap removed.
 */
export function renderReplySubject(previousSubject: string | undefined, fallback: string): string {
  const base = sanitiseHeaderValue(previousSubject ?? '');
  const stripped = base.replace(/^(?:(?:re|aw|sv|fwd?)\s*:\s*)+/i, '').trim();
  const usable = stripped.length > 0 ? stripped : sanitiseHeaderValue(fallback);
  return `Re: ${usable}`;
}

/**
 * Builds a reply subject: existing reply prefixes are collapsed, control characters are
 * removed and the result is capped so a long thread cannot produce an absurd header.
 *
 * Only an admitted subject is capped. The caller measures `renderReplySubject` first, so a
 * subject too long to send is refused rather than silently shortened to fit.
 */
export function buildReplySubject(previousSubject: string | undefined, fallback: string): string {
  const prefixed = renderReplySubject(previousSubject, fallback);
  return prefixed.length > MAX_SUBJECT_LENGTH
    ? prefixed.slice(0, MAX_SUBJECT_LENGTH).trimEnd()
    : prefixed;
}
