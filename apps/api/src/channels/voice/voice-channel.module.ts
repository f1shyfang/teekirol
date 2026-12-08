import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { VoiceChannelAdapter, VoiceChannelLogger } from '@teekirol/integrations/channels/voice';
import { silentVoiceChannelLogger } from '@teekirol/integrations/channels/voice';

import { VoiceCallbackController } from './voice-callback.controller.js';
import { VoiceChannelService } from './voice-channel.service.js';

/** Injection tokens, so the composition root supplies instances rather than having them constructed here. */
export const VOICE_CHANNEL_ADAPTER = 'VOICE_CHANNEL_ADAPTER';
export const VOICE_CHANNEL_LOGGER = 'VOICE_CHANNEL_LOGGER';
export const VOICE_CHANNEL_CLOCK = 'VOICE_CHANNEL_CLOCK';

export interface VoiceChannelModuleOptions {
  /** Built by the composition root from the integrations package and the repositories. */
  readonly adapter: VoiceChannelAdapter;
  readonly logger?: VoiceChannelLogger;
  /** RFC 3339 clock, injected so callback receipts are testable. */
  readonly clock?: () => string;
}

/**
 * Registers the voice callback route.
 *
 * The module owns no wiring of its own: the adapter, its repositories and its speech
 * providers are composed by the application root, which is the only place that knows
 * which telephony provider and database are configured. Import it as
 * `VoiceChannelModule.forRoot({ adapter })` in `AppModule`.
 */
@Module({})
export class VoiceChannelModule {
  static forRoot(options: VoiceChannelModuleOptions): DynamicModule {
    return {
      module: VoiceChannelModule,
      controllers: [VoiceCallbackController],
      providers: [
        { provide: VOICE_CHANNEL_ADAPTER, useValue: options.adapter },
        { provide: VOICE_CHANNEL_LOGGER, useValue: options.logger ?? silentVoiceChannelLogger },
        { provide: VOICE_CHANNEL_CLOCK, useValue: options.clock ?? (() => new Date().toISOString()) },
        {
          provide: VoiceChannelService,
          useFactory: (adapter: VoiceChannelAdapter, logger: VoiceChannelLogger, clock: () => string) =>
            new VoiceChannelService(adapter, { logger, clock }),
          inject: [VOICE_CHANNEL_ADAPTER, VOICE_CHANNEL_LOGGER, VOICE_CHANNEL_CLOCK],
        },
      ],
      exports: [VoiceChannelService],
    };
  }
}
