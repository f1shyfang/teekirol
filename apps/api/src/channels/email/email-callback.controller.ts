import { BadRequestException, Controller, HttpCode, HttpException, HttpStatus, Inject, Post, Req, UnauthorizedException } from '@nestjs/common';

import { deliveryKey } from '@teekirol/shared-types';
import type { EmailInboundHandler, EmailInboundResult } from '@teekirol/integrations/channels/email';

import { callbackRequestError, toCallbackRequest, type EmailCallbackHttpRequest } from './email-callback.request.js';

/**
 * Inbound email callback route.
 *
 * The route only authenticates and normalises. It writes nothing about a case: the handler it
 * is given owns deduplication and intake, and the case layer decides identity. Responses:
 *
 * - 202 for an accepted message and for a duplicate. A duplicate is acknowledged because the
 *   provider must stop retrying; the duplicate is reported in the body, not created.
 * - 202 for a scoped platform refusal, after the handler has committed its block. The provider
 *   gets the bounded reason code and nothing else, so it stops retrying without learning the
 *   content or the internal decision reference.
 * - 401 when the callback cannot be authenticated. Nothing is parsed into a message.
 * - 400 when the callback is authenticated but not usable (malformed body, unknown mailbox).
 * - 503 when no decision was committed, so a retry is safe and expected, and when the handler
 *   itself throws: the provider retries a transient error and never sees exception text.
 *
 * The provider is not selected for the pilot; this route is provider-agnostic and the
 * signature scheme lives behind `EmailCallbackAuthenticator`.
 */

export const EMAIL_INBOUND_HANDLER = Symbol('EMAIL_INBOUND_HANDLER');

export type EmailCallbackResponse =
  | {
      readonly status: 'accepted' | 'duplicate';
      readonly messageId: string;
      /** Deduplication key the delivery was claimed under: channel, address and delivery id. */
      readonly deliveryKey: string;
    }
  /** A durable, scoped refusal: the bounded reason code is the whole body. */
  | { readonly status: 'refused'; readonly code: string };

/** The one body an infrastructure failure returns: no detail, no content, retry is safe. */
const RETRY_RESPONSE = { code: 'handler_unavailable' } as const;

@Controller('channels/email')
export class EmailCallbackController {
  constructor(@Inject(EMAIL_INBOUND_HANDLER) private readonly handler: EmailInboundHandler) {}

  @Post('callback')
  @HttpCode(HttpStatus.ACCEPTED)
  async receive(@Req() request: EmailCallbackHttpRequest): Promise<EmailCallbackResponse> {
    const resolution = toCallbackRequest(request, new Date().toISOString());
    if (resolution.kind === 'unusable') throw callbackRequestError(resolution);

    let result: EmailInboundResult;
    try {
      result = await this.handler.receive(resolution.request);
    } catch {
      // The exception's text is not part of any response: it can carry a body, an address or
      // a provider payload. A retryable failure is all the provider is told.
      throw new HttpException(RETRY_RESPONSE, HttpStatus.SERVICE_UNAVAILABLE);
    }

    switch (result.kind) {
      case 'accepted':
        // The message is admitted but nothing durable holds it yet: acknowledging would tell the
        // provider to stop retrying a delivery only this process ever saw.
        if (result.pendingConsumer === true) {
          throw new HttpException(RETRY_RESPONSE, HttpStatus.SERVICE_UNAVAILABLE);
        }
        return {
          status: 'accepted',
          messageId: result.message.messageId,
          deliveryKey: deliveryKey(result.message),
        };
      case 'duplicate':
        return { status: 'duplicate', messageId: result.messageId, deliveryKey: result.deliveryKey };
      case 'guard_refused':
        // The decision and its terminal disposition are already committed, so the delivery is
        // acknowledged: retrying the same callback cannot change a durable refusal.
        return { status: 'refused', code: result.code };
      case 'guard_unavailable':
        throw new HttpException(RETRY_RESPONSE, HttpStatus.SERVICE_UNAVAILABLE);
      case 'unauthenticated':
        throw new UnauthorizedException({ code: result.code, detail: result.detail });
      case 'invalid':
        throw new BadRequestException({ code: result.code, detail: result.detail });
      default:
        throw new HttpException(RETRY_RESPONSE, HttpStatus.SERVICE_UNAVAILABLE);
    }
  }
}
