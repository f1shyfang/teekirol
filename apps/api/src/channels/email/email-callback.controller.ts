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
 * - 401 when the callback cannot be authenticated. Nothing is parsed into a message.
 * - 400 when the callback is authenticated but not usable (malformed body, unknown mailbox).
 * - 500 when the handler itself fails, so the provider retries a transient error.
 *
 * The provider is not selected for the pilot; this route is provider-agnostic and the
 * signature scheme lives behind `EmailCallbackAuthenticator`.
 */

export const EMAIL_INBOUND_HANDLER = Symbol('EMAIL_INBOUND_HANDLER');

export interface EmailCallbackResponse {
  readonly status: 'accepted' | 'duplicate';
  readonly messageId: string;
  /** Deduplication key the delivery was claimed under: channel, address and delivery id. */
  readonly deliveryKey: string;
}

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
    } catch (error) {
      throw new HttpException(
        {
          code: 'handler_failed',
          detail: error instanceof Error ? error.message : 'the inbound handler failed',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    switch (result.kind) {
      case 'accepted':
        return {
          status: 'accepted',
          messageId: result.message.messageId,
          deliveryKey: deliveryKey(result.message),
        };
      case 'duplicate':
        return { status: 'duplicate', messageId: result.messageId, deliveryKey: result.deliveryKey };
      case 'unauthenticated':
        throw new UnauthorizedException({ code: result.code, detail: result.detail });
      case 'invalid':
        throw new BadRequestException({ code: result.code, detail: result.detail });
      default:
        throw new HttpException({ code: 'unhandled_outcome' }, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }
}
