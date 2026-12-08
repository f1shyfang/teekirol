import { BadRequestException } from '@nestjs/common';

import type { EmailCallbackRequest } from '@teekirol/integrations/channels/email';

/**
 * Turns the framework request into the callback shape the email adapter authenticates.
 *
 * The signature covers the exact bytes the provider sent, so the raw body must be captured
 * before JSON parsing. `toCallbackRequest` never re-serialises a parsed body: if the raw
 * bytes are unavailable the callback is refused, because a signature checked against a
 * re-encoded body would either always fail or, worse, pass for a different payload.
 */

/** The parts of the HTTP request an email callback needs. */
export interface EmailCallbackHttpRequest {
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Bytes captured by the framework body parser. A string is accepted for tests. */
  readonly rawBody?: string | Uint8Array;
  /** Parsed body. Present but deliberately unused for signature verification. */
  readonly body?: unknown;
}

export type CallbackRequestResolution =
  | { readonly kind: 'usable'; readonly request: EmailCallbackRequest }
  | { readonly kind: 'unusable'; readonly code: CallbackRequestRejectionCode; readonly detail: string };

export type CallbackRequestRejectionCode = 'raw_body_unavailable' | 'headers_unavailable';

export function toCallbackRequest(
  raw: EmailCallbackHttpRequest,
  receivedAt: string,
): CallbackRequestResolution {
  if (raw.headers === undefined || raw.headers === null) {
    return {
      kind: 'unusable',
      code: 'headers_unavailable',
      detail: 'the callback request has no headers to authenticate',
    };
  }

  let body: string | undefined;
  if (typeof raw.rawBody === 'string') {
    body = raw.rawBody;
  } else if (raw.rawBody instanceof Uint8Array) {
    body = Buffer.from(raw.rawBody).toString('utf8');
  }

  if (body === undefined || body.length === 0) {
    return {
      kind: 'unusable',
      code: 'raw_body_unavailable',
      detail:
        'the raw request body was not captured; enable rawBody on the Nest application so the provider signature covers the received bytes',
    };
  }

  return { kind: 'usable', request: { headers: raw.headers, rawBody: body, receivedAt } };
}

/** Turns an unusable transport-level request into the HTTP error the provider sees. */
export function callbackRequestError(resolution: Extract<CallbackRequestResolution, { kind: 'unusable' }>): BadRequestException {
  return new BadRequestException({ code: resolution.code, detail: resolution.detail });
}
