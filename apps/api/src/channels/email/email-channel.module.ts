import { Module, type DynamicModule } from '@nestjs/common';

import type { EmailInboundHandler } from '@teekirol/integrations/channels/email';

import { EMAIL_INBOUND_HANDLER, EmailCallbackController } from './email-callback.controller.js';

/**
 * Registers the inbound email callback route.
 *
 * The composition root supplies the configured `EmailChannelAdapter` (or any handler with the
 * same `receive` method). Nothing in this module builds the adapter: the authenticator secret,
 * the mailbox-to-company mapping and the delivery repository are composition concerns, and
 * keeping them out of the route is what lets the same route serve a fixture provider in tests
 * and a real provider in the pilot.
 *
 * The application must be created with `rawBody` enabled so the callback signature can be
 * verified against the bytes the provider sent:
 *
 * ```ts
 * const app = await NestFactory.create(AppModule, { rawBody: true });
 * ```
 */

export interface EmailChannelModuleOptions {
  readonly handler: EmailInboundHandler;
}

@Module({})
export class EmailChannelModule {
  static forRoot(options: EmailChannelModuleOptions): DynamicModule {
    return {
      module: EmailChannelModule,
      controllers: [EmailCallbackController],
      providers: [{ provide: EMAIL_INBOUND_HANDLER, useValue: options.handler }],
      exports: [EMAIL_INBOUND_HANDLER],
    };
  }
}
