import type { VoiceCallbackRequest } from '@teekirol/integrations/channels/voice';

import { callbackBodyHttpFailure, readCallbackBody, type CallbackHostRequest } from '../callback-host.js';

/**
 * The HTTP shapes the callback route needs.
 *
 * They are declared here instead of importing a body-parser type so the route can be exercised
 * without a framework and without depending on how the request object is shaped. The body comes
 * from the shared bounded reader in `channels/callback-host.ts`, which reads the original bytes
 * before any parser: signatures are computed over those bytes, and a parsed document is never
 * re-serialised to stand in for them.
 */

export interface VoiceHttpHeaders {
  readonly [name: string]: string | string[] | undefined;
}

export interface VoiceHttpRequest extends CallbackHostRequest {
  readonly headers: VoiceHttpHeaders;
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
  | { readonly kind: 'read'; readonly rawBody: string }
  | { readonly kind: 'unavailable'; readonly statusCode: number; readonly code: string };

/**
 * Recovers the body that was signed.
 *
 * There is exactly one source: the bounded read the callback host recorded. A request without
 * one is a composition fault (the application parsed first, or never mounted the host), and it
 * fails closed with a retryable status instead of a re-serialised stand-in.
 */
export function extractCallbackPayload(request: VoiceHttpRequest): VoiceHttpPayload {
  const body = readCallbackBody(request);
  if (body.kind === 'verified') return { kind: 'read', rawBody: body.text };
  const problem = callbackBodyHttpFailure(body);
  return { kind: 'unavailable', statusCode: problem.statusCode, code: problem.body.code };
}

/** Builds the channel's callback request from a framework request. */
export function toVoiceCallbackRequest(input: {
  readonly request: VoiceHttpRequest;
  readonly rawBody: string;
  readonly receivedAt: string;
}): VoiceCallbackRequest {
  return {
    rawBody: input.rawBody,
    headers: normalizeHeaders(input.request.headers),
    receivedAt: input.receivedAt,
  };
}
