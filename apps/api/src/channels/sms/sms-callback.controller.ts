import { Controller, HttpCode, HttpException, Inject, Param, Post, Req } from '@nestjs/common';
import {
  toSmsCallbackAck,
  type SmsCallbackResult,
  type SmsChannelWorkflow,
  type SmsClock,
} from '@teekirol/integrations/channels/sms';

import { callbackBodyHttpFailure, readCallbackBody, type CallbackHostRequest } from '../callback-host.js';

/**
 * The provider callback endpoint.
 *
 * `POST /channels/sms/callbacks/:endpointId` is the whole inbound surface: the endpoint id
 * in the path says which provisioned number the callback is for, and nothing else in the
 * request decides the company.
 *
 * Two deployment requirements, both owned by the composition root:
 *
 * 1. The bounded callback host bounds the body before any parser:
 *    `NestFactory.create(AppModule, { bodyParser: false })` with `createCallbackHostModule()`
 *    imported beside this module. The provider signature covers the exact request bytes, so the
 *    controller only accepts a body the host read and stamped; a bootstrap that parses first is
 *    refused instead of being verified against a re-serialisation.
 * 2. Route registration: the module that provides this controller is built by
 *    `createSmsChannelModule` and registered by the composition root, not here.
 */

export const SMS_CHANNEL_WORKFLOW = 'SMS_CHANNEL_WORKFLOW';
export const SMS_CHANNEL_CLOCK = 'SMS_CHANNEL_CLOCK';

/** The parts of the request this controller reads. Express satisfies this structurally. */
export interface SmsHttpRequest extends CallbackHostRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

export interface SmsCallbackAckBody {
  readonly delivery: 'accepted' | 'duplicate' | 'rejected';
  readonly messageId?: string;
  readonly reason?: string;
  readonly detail?: string;
}

@Controller('channels/sms')
export class SmsCallbackController {
  constructor(
    @Inject(SMS_CHANNEL_WORKFLOW) private readonly workflow: SmsChannelWorkflow,
    @Inject(SMS_CHANNEL_CLOCK) private readonly clock: SmsClock,
  ) {}

  @Post('callbacks/:endpointId')
  // 200 for every accepted delivery, including a duplicate: a provider retries anything it
  // does not see acknowledged. Refusals throw and carry their own status.
  @HttpCode(200)
  async callback(@Param('endpointId') endpointId: string, @Req() request: SmsHttpRequest): Promise<SmsCallbackAckBody> {
    // The original bytes, bounded before any parser. A request without a recorded read is a
    // composition fault, not a provider error, and is answered retryably rather than verified
    // against a body nobody bounded.
    const body = readCallbackBody(request);
    if (body.kind !== 'verified') {
      const problem = callbackBodyHttpFailure(body);
      throw new HttpException(
        { delivery: 'rejected', reason: problem.body.code },
        problem.statusCode,
      );
    }

    const result: SmsCallbackResult = await this.workflow.handleCallback({
      endpointId,
      headers: request.headers,
      rawBody: body.text,
      receivedAt: this.clock.now(),
    });

    const ack = toSmsCallbackAck(result);
    if (ack.status >= 400) throw new HttpException(ack.body, ack.status);
    return ack.body;
  }
}
