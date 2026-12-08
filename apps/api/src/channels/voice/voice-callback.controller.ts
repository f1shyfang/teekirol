import { Controller, Post, Req, Res } from '@nestjs/common';

import { VoiceChannelService } from './voice-channel.service.js';
import type { VoiceHttpRequest, VoiceHttpResponse } from './voice-http.js';

/**
 * Provider callback route for the Australian voice channel.
 *
 * The route is deliberately thin: it passes the raw body and headers through and lets
 * the service decide the status. It reads no session, cookie or operator credential —
 * authorisation is the provider signature scoped to the provisioned number (see
 * `resolveAndAuthorizeCallback` in the integrations package), which is what makes
 * inbound calls operator-independent.
 *
 * The app must be created with `{ rawBody: true }` so `req.rawBody` holds the bytes
 * that were signed; see the README.
 */
@Controller('channels/voice')
export class VoiceCallbackController {
  constructor(private readonly service: VoiceChannelService) {}

  @Post('callback')
  async callback(@Req() request: VoiceHttpRequest, @Res() response: VoiceHttpResponse): Promise<void> {
    const result = await this.service.handleCallback(request);
    response.status(result.statusCode).json(result.body);
  }
}
