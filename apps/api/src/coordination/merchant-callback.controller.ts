import { Controller, HttpCode, HttpException, Inject, Post, Req } from '@nestjs/common';

import { MERCHANT_CALLBACK_PATH, type MerchantCallbackRequest } from './callback.js';
import type { MerchantCallbackHandler } from './callback-handler.js';
import { COORDINATION_CALLBACK_HANDLER } from './ports.js';

/**
 * The fixture merchant's reply callback.
 *
 * This route is dedicated to the sandbox transport. It never enters customer chat intake,
 * never links an account and never accepts a case id: it authenticates the provider and the
 * merchant over the raw bytes and hands the authenticated reply to the coordination service,
 * which can only resolve evidence for a send that already exists.
 *
 * Status codes:
 *
 * - 202 for accepted, duplicate and quarantined — the provider must stop retrying, and the
 *   body says which happened;
 * - 400 for a body that cannot be authenticated at all (missing, not UTF-8, not JSON, or not
 *   the callback schema);
 * - 401 for a signature, timestamp, account or merchant principal that does not authenticate;
 * - 413 for a body over the configured limit;
 * - 500 when intake itself fails, so a transient error is retried.
 */
@Controller()
export class MerchantCallbackController {
  constructor(
    @Inject(COORDINATION_CALLBACK_HANDLER) private readonly handler: MerchantCallbackHandler,
  ) {}

  @Post(MERCHANT_CALLBACK_PATH.replace(/^\//, ''))
  @HttpCode(202)
  async receive(@Req() request: MerchantCallbackRequest): Promise<{ status: string; detail: string }> {
    const raw = request.rawBody;
    const result = await this.handler.receive({
      headers: request.headers,
      // The exact bytes, before any JSON parsing: a signature over a re-encoded body would
      // either always fail or, worse, pass for a different payload.
      ...(raw === undefined ? {} : { rawBody: raw }),
    });
    if (result.kind === 'rejected') {
      throw new HttpException({ code: result.code, detail: result.detail }, result.status);
    }
    return { status: result.outcome.status, detail: result.outcome.detail };
  }
}
