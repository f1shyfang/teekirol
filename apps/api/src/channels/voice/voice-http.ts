import type { VoiceCallbackRequest } from '@teekirol/integrations/channels/voice';

/**
 * The HTTP shapes the callback route needs.
 *
 * They are declared here instead of importing a body-parser type so the route can be
 * exercised without a framework and without depending on how the request object is
 * shaped. Nest's `rawBody` option puts the exact bytes on `rawBody`; signatures are
 * computed over those bytes, never over re-serialised JSON.
 */

export interface VoiceHttpHeaders {
  readonly [name: string]: string | string[] | undefined;
}

export interface VoiceHttpRequest {
  readonly headers: VoiceHttpHeaders;
  /** Present when the app is created with `{ rawBody: true }`. A Buffer or a string. */
  readonly rawBody?: unknown;
  readonly body?: unknown;
}

export interface VoiceHttpResponse {
  status(code: number): { json(body: unknown): unknown };
}

/** Lowercase header names with a single value, because signatures read exact names. */
export function normalizeHeaders(headers: VoiceHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    normalized[name.toLowerCase()] = Array.isArray(value) ? (value[0] ?? '') : value;
  }
  return normalized;
}

export type VoiceHttpPayload =
  | { readonly kind: 'raw'; readonly rawBody: string }
  | { readonly kind: 'reserialised'; readonly rawBody: string }
  | { readonly kind: 'missing' };

interface TextDecoderLike {
  decode(input: Uint8Array): string;
}

/**
 * Recovers the body that was signed.
 *
 * The raw bytes are the only trustworthy source. Re-serialising a parsed body is a
 * fallback that usually reproduces the same bytes, and the caller logs it, because a
 * mismatch shows up as a signature failure rather than as an accepted forgery.
 */
export function extractCallbackPayload(request: VoiceHttpRequest): VoiceHttpPayload {
  const raw = request.rawBody;
  if (typeof raw === 'string' && raw.length > 0) {
    return { kind: 'raw', rawBody: raw };
  }
  if (raw instanceof Uint8Array) {
    const Decoder = (globalThis as unknown as { TextDecoder?: new () => TextDecoderLike }).TextDecoder;
    if (Decoder !== undefined) return { kind: 'raw', rawBody: new Decoder().decode(raw) };
  }
  if (typeof request.body === 'string' && request.body.length > 0) {
    return { kind: 'reserialised', rawBody: request.body };
  }
  if (request.body !== null && typeof request.body === 'object') {
    return { kind: 'reserialised', rawBody: JSON.stringify(request.body) };
  }
  return { kind: 'missing' };
}

/** Builds the channel's callback request from a framework request. */
export function toVoiceCallbackRequest(input: {
  readonly request: VoiceHttpRequest;
  readonly payload: Extract<VoiceHttpPayload, { rawBody: string }>;
  readonly receivedAt: string;
}): VoiceCallbackRequest {
  return {
    rawBody: input.payload.rawBody,
    headers: normalizeHeaders(input.request.headers),
    receivedAt: input.receivedAt,
  };
}
