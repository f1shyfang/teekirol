/**
 * The request shape a WhatsApp callback handler hands to this adapter.
 *
 * `rawBody` is the exact body text as received. A provider signature covers those bytes,
 * so the adapter must never be given a re-serialised object: the API layer keeps the raw
 * body (Nest's `rawBody: true`) and passes it through unchanged.
 */

export type HeaderBag = Readonly<Record<string, string | string[] | undefined>>;

export interface RawCallbackRequest {
  readonly method: 'GET' | 'POST';
  readonly headers: HeaderBag;
  readonly query: HeaderBag;
  readonly rawBody: string;
  /** When the adapter took delivery. Used only when the payload carries no timestamp. */
  readonly receivedAt: string;
}

/** First value of a header, matched case-insensitively. */
export function readHeaderValue(headers: HeaderBag, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) return value[0];
    return value ?? undefined;
  }
  return undefined;
}

/** First value of a query parameter. */
export function readQueryValue(query: HeaderBag, name: string): string | undefined {
  const value = query[name];
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
}
