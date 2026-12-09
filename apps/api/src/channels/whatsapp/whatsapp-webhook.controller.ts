import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';

import { callbackBodyHttpFailure, readCallbackBody, type CallbackHostRequest } from '../callback-host.js';
import type { Clock, RawCallbackRequest } from './channel-package.js';
import { WhatsAppInboundGateway } from './whatsapp-gateways.js';
import { WHATSAPP_CLOCK } from './tokens.js';

/**
 * Provider callbacks for the WhatsApp channel.
 *
 * `GET /channels/whatsapp/webhook` answers the subscription handshake; `POST` receives
 * customer messages. The API must be created with `bodyParser: false` and import the bounded
 * callback host, so the signature is checked over the bytes the provider signed: a
 * re-serialised body will not match, and a request the host did not bound is refused rather
 * than verified against a parser's re-encoding.
 *
 * Status codes are deliberate: 401 for a callback that is not properly signed, 400 for a
 * body that is not JSON, and 200 for anything already handled — including duplicates and
 * messages the adapter could not use — so the provider does not retry a delivery that is
 * recorded.
 */

export interface WhatsAppHttpRequest extends CallbackHostRequest {
  readonly method?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
  readonly query?: Record<string, string | string[] | undefined>;
  readonly body?: unknown;
}

export interface WhatsAppCallbackResponse {
  readonly status: 'processed' | 'retry';
  readonly accepted: number;
  readonly duplicates: number;
  readonly rejected: number;
  readonly ignored: number;
  readonly acceptedMessageIds: readonly string[];
}

/** Answered when the guard could not commit: the provider must retry, and may resend. */
const RETRY_RESPONSE: WhatsAppCallbackResponse = {
  status: 'retry',
  accepted: 0,
  duplicates: 0,
  rejected: 0,
  ignored: 0,
  acceptedMessageIds: [],
};

function toHandshakeRequest(request: WhatsAppHttpRequest, receivedAt: string): RawCallbackRequest {
  // The subscription handshake carries no body: only the query is read.
  return {
    method: 'GET',
    headers: request.headers ?? {},
    query: request.query ?? {},
    rawBody: '',
    receivedAt,
  };
}

function toCallbackRequest(request: WhatsAppHttpRequest, receivedAt: string): RawCallbackRequest {
  const body = readCallbackBody(request);
  if (body.kind !== 'verified') {
    const problem = callbackBodyHttpFailure(body);
    throw new HttpException({ status: 'retry', code: problem.body.code }, problem.statusCode);
  }
  return {
    method: 'POST',
    headers: request.headers ?? {},
    query: request.query ?? {},
    rawBody: body.text,
    receivedAt,
  };
}

@Controller('channels/whatsapp')
export class WhatsAppWebhookController {
  constructor(
    private readonly inbound: WhatsAppInboundGateway,
    @Inject(WHATSAPP_CLOCK) private readonly clock: Clock,
  ) {}

  @Get('webhook')
  @Header('content-type', 'text/plain; charset=utf-8')
  verifySubscription(@Req() request: WhatsAppHttpRequest): string {
    const handshake = this.inbound.handshake(toHandshakeRequest(request, this.clock.now()));
    if (!handshake.ok) throw new ForbiddenException(handshake.detail);
    return handshake.challenge;
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async receiveCallback(@Req() request: WhatsAppHttpRequest): Promise<WhatsAppCallbackResponse> {
    const outcome = await this.inbound.acceptCallback(toCallbackRequest(request, this.clock.now()));
    if (outcome.kind === 'callback_rejected') {
      if (outcome.reason === 'unauthenticated') throw new UnauthorizedException(outcome.detail);
      if (outcome.reason === 'body_too_large') {
        throw new HttpException({ code: 'callback_body_too_large' }, HttpStatus.PAYLOAD_TOO_LARGE);
      }
      if (outcome.reason === 'unsupported_encoding') {
        throw new HttpException({ code: 'callback_encoding_unsupported' }, HttpStatus.UNSUPPORTED_MEDIA_TYPE);
      }
      throw new BadRequestException(outcome.detail);
    }
    if (outcome.kind === 'guard_unavailable' || outcome.kind === 'storage_unavailable') {
      // No durable decision or delivery was committed, so the callback is not acknowledged: an
      // infrastructure failure asks the provider to retry instead of dropping customer content
      // or losing a delivery it believes was accepted.
      throw new HttpException(RETRY_RESPONSE, HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (outcome.accepted.some((accepted) => accepted.pendingConsumer === true)) {
      // An admitted item was never handed to a durable consumer, so its intake is still pending.
      // Acknowledging would publish message ids the provider treats as delivered and never resends.
      throw new HttpException(RETRY_RESPONSE, HttpStatus.SERVICE_UNAVAILABLE);
    }
    return {
      status: 'processed',
      accepted: outcome.accepted.length,
      duplicates: outcome.duplicates.length,
      rejected: outcome.rejected.length,
      ignored: outcome.ignored.length,
      acceptedMessageIds: outcome.accepted.map((accepted) => accepted.message.messageId),
    };
  }
}
