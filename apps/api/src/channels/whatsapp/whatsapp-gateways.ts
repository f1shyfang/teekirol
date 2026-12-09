import { Inject, Injectable } from '@nestjs/common';

import type {
  InboundOutcome,
  RawCallbackRequest,
  ReplyOutcome,
  SendReplyCommand,
  SubscriptionHandshake,
  WhatsAppInboundService,
  WhatsAppReplyService,
} from './channel-package.js';
import { WHATSAPP_INBOUND_SERVICE, WHATSAPP_REPLY_SERVICE } from './tokens.js';

/**
 * The two entry points the rest of the API uses for WhatsApp.
 *
 * Inbound: `WhatsAppInboundGateway.acceptCallback(request)` authenticates, normalises,
 * deduplicates and returns the accepted deliveries. The case pipeline consumes
 * `outcome.accepted`; when `accepted[].requiresVerification` is true the customer is
 * continuing a case that has not been verified on this channel, so identity must run
 * before anything is disclosed. `handshake(request)` answers the provider subscription.
 *
 * Outbound: `WhatsAppReplyGateway.sendReply(command)` sends a customer reply on the
 * WhatsApp conversation it answers. A `rejected` outcome with reason `channel_not_owned`
 * means the reply belongs to another channel adapter; `consent_required` means the
 * customer has not granted permission for the other address, so ask first.
 */

@Injectable()
export class WhatsAppInboundGateway {
  constructor(@Inject(WHATSAPP_INBOUND_SERVICE) private readonly service: WhatsAppInboundService) {}

  acceptCallback(request: RawCallbackRequest): Promise<InboundOutcome> {
    return this.service.acceptCallback(request);
  }

  handshake(request: RawCallbackRequest): SubscriptionHandshake {
    return this.service.handshake(request);
  }
}

@Injectable()
export class WhatsAppReplyGateway {
  constructor(@Inject(WHATSAPP_REPLY_SERVICE) private readonly service: WhatsAppReplyService) {}

  sendReply(command: SendReplyCommand): Promise<ReplyOutcome> {
    return this.service.sendReply(command);
  }
}
