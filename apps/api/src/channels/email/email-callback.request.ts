import { HttpException, HttpStatus } from '@nestjs/common';

import type { EmailCallbackRequest } from '@teekirol/integrations/channels/email';

import { callbackBodyHttpFailure, readCallbackBody, type CallbackHostRequest } from '../callback-host.js';

/**
 * Turns the framework request into the callback shape the email adapter authenticates.
 *
 * The signature covers the exact bytes the provider sent, so the body must come from the
 * bounded reader in `channels/callback-host.ts`, before any parser. `toCallbackRequest` never
 * re-serialises a parsed body and never reads `request.body`: with no bounded read recorded the
 * callback is refused, because a signature checked against a re-encoded body would either
 * always fail or, worse, pass for a different payload.
 */

/** The parts of the HTTP request an email callback needs. */
export interface EmailCallbackHttpRequest extends CallbackHostRequest {
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Parsed body. Present but deliberately unused for signature verification. */
  readonly body?: unknown;
}

export type CallbackRequestRejectionCode =
  | 'headers_unavailable'
  /** The application parsed first, or never mounted the bounded callback host. */
  | 'callback_reader_unverified'
  | 'callback_body_too_large'
  | 'callback_encoding_unsupported'
  | 'callback_body_not_text'
  | 'callback_body_missing';

export type CallbackRequestResolution =
  | { readonly kind: 'usable'; readonly request: EmailCallbackRequest }
  | { readonly kind: 'unusable'; readonly code: CallbackRequestRejectionCode; readonly detail: string };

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

  // The bounded read is the only source of a body: no body means no signature to check.
  const body = readCallbackBody(raw);
  if (body.kind === 'unverified_reader') {
    return {
      kind: 'unusable',
      code: 'callback_reader_unverified',
      detail:
        'the raw request body was not bounded by the callback host; mount the callback host module and create the application with bodyParser disabled',
    };
  }
  if (body.kind === 'rejected') {
    switch (body.failure) {
      case 'body_too_large':
        return {
          kind: 'unusable',
          code: 'callback_body_too_large',
          detail: 'the callback body is larger than this endpoint accepts',
        };
      case 'unsupported_encoding':
        return {
          kind: 'unusable',
          code: 'callback_encoding_unsupported',
          detail: 'the callback body uses an encoding this endpoint does not accept',
        };
      case 'malformed_text':
        return {
          kind: 'unusable',
          code: 'callback_body_not_text',
          detail: 'the callback body is not well-formed UTF-8',
        };
      case 'missing_body':
        return { kind: 'unusable', code: 'callback_body_missing', detail: 'the callback body is empty' };
    }
  }

  return { kind: 'usable', request: { headers: raw.headers, rawBody: body.text, receivedAt } };
}

/** Turns an unusable transport-level request into the HTTP error the provider sees. */
export function callbackRequestError(
  resolution: Extract<CallbackRequestResolution, { kind: 'unusable' }>,
): HttpException {
  switch (resolution.code) {
    case 'callback_reader_unverified':
      return httpProblem(callbackBodyHttpFailure({ kind: 'unverified_reader' }));
    case 'callback_body_too_large':
      return httpProblem(callbackBodyHttpFailure({ kind: 'rejected', failure: 'body_too_large' }));
    case 'callback_encoding_unsupported':
      return httpProblem(callbackBodyHttpFailure({ kind: 'rejected', failure: 'unsupported_encoding' }));
    case 'callback_body_not_text':
      return httpProblem(callbackBodyHttpFailure({ kind: 'rejected', failure: 'malformed_text' }));
    case 'callback_body_missing':
      return httpProblem(callbackBodyHttpFailure({ kind: 'rejected', failure: 'missing_body' }));
    case 'headers_unavailable':
      return new HttpException({ code: resolution.code }, HttpStatus.BAD_REQUEST);
  }
}

function httpProblem(problem: { readonly statusCode: number; readonly body: { readonly code: string } }): HttpException {
  return new HttpException(problem.body, problem.statusCode as HttpStatus);
}
