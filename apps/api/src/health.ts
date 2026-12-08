import { Controller, Get, Module } from '@nestjs/common';

/**
 * Liveness, unchanged from the starter.
 *
 * The concierge pilot is opt-in. When `CONCIERGE_MODE` is not set the API starts this module
 * alone: the same `GET /health` body on the same `PORT`, with no database client, no AI
 * client and no pilot configuration. That keeps an ordinary `pnpm --filter @teekirol/api
 * start` bootable on a machine that has never been configured for the pilot.
 *
 * The pilot app registers this controller too, so the endpoint cannot drift between the two
 * modes.
 */

@Controller()
export class HealthController {
  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}

/** The baseline application: health only, and deliberately nothing else. */
@Module({ controllers: [HealthController] })
export class HealthModule {}
