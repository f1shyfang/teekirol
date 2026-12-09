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

import type { Clock, RawCallbackRequest } from './channel-package.js';
import { WhatsAppInboundGateway } from './whatsapp-gateways.js';
import { WHATSAPP_CLOCK } from './tokens.js';

/**
 * Provider callbacks for the WhatsApp channel.
 *
 * `GET /channels/whatsapp/webhook` answers the subscription handshake; `POST` receives
 * customer messages. The API must be created with `rawBody: true` (NestFactory) so the
 * signature can be checked over the bytes the provider signed — a re-serialised body will
 * not match and every callback would be refused.
 *
 * Status codes are deliberate: 401 for a callback that is not properly signed, 400 for a
 * body that is not JSON, and 200 for anything already handled — including duplicates and
 * messages the adapter could not use — so the provider does not retry a delivery that is
 * recorded.
 */

export interface WhatsAppHttpRequest {
  readonly method?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
  readonly query?: Record<string, string | string[] | undefined>;
  /** Set by Nest when the app is created with `rawBody: true`. */
  readonly rawBody?: string | { toString(encoding?: string): string };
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

function readRawBody(request: WhatsAppHttpRequest): string {
  const rawBody = request.rawBody;
  if (typeof rawBody === 'string') return rawBody;
  if (rawBody !== undefined && typeof rawBody.toString === 'function') return rawBody.toString('utf8');
  // Fail closed: `body` has already been parsed and re-encoding it would not match the
  // signature, so the callback is treated as unsigned rather than trusted.
  return '';
}

function toCallbackRequest(request: WhatsAppHttpRequest, receivedAt: string): RawCallbackRequest {
  return {
    method: request.method === 'GET' ? 'GET' : 'POST',
    headers: request.headers ?? {},
    query: request.query ?? {},
    rawBody: readRawBody(request),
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
    const handshake = this.inbound.handshake(toCallbackRequest(request, this.clock.now()));
    if (!handshake.ok) throw new ForbiddenException(handshake.detail);
    return handshake.challenge;
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async receiveCallback(@Req() request: WhatsAppHttpRequest): Promise<WhatsAppCallbackResponse> {
    const outcome = await this.inbound.acceptCallback(toCallbackRequest(request, this.clock.now()));
    if (outcome.kind === 'callback_rejected') {
      if (outcome.reason === 'unauthenticated') throw new UnauthorizedException(outcome.detail);
      throw new BadRequestException(outcome.detail);
    }
    if (outcome.kind === 'guard_unavailable') {
      // No durable decision was committed, so the callback is not acknowledged: an
      // infrastructure failure asks the provider to retry instead of dropping customer content.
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
