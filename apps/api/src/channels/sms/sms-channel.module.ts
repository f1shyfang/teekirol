import { Module, type DynamicModule } from '@nestjs/common';
import type { SmsChannelWorkflow, SmsClock } from '@teekirol/integrations/dist/channels/sms/index.js';

import { SMS_CHANNEL_CLOCK, SMS_CHANNEL_WORKFLOW, SmsCallbackController } from './sms-callback.controller.js';

/**
 * The SMS channel as a Nest module, exported unregistered.
 *
 * Route registration and the workflow's own dependencies (endpoints, signing secrets,
 * transport, conversation port, delivery ledger) belong to the composition root, so this
 * module is assembled from what it is given instead of reaching for a vendor client or a
 * credential itself. `apps/api/src/channels/sms/README.md` lists what J must supply.
 */

export interface SmsChannelModuleOptions {
  readonly workflow: SmsChannelWorkflow;
  readonly clock: SmsClock;
}

@Module({})
export class SmsChannelModule {}

export function createSmsChannelModule(options: SmsChannelModuleOptions): DynamicModule {
  return {
    module: SmsChannelModule,
    controllers: [SmsCallbackController],
    providers: [
      { provide: SMS_CHANNEL_WORKFLOW, useValue: options.workflow },
      { provide: SMS_CHANNEL_CLOCK, useValue: options.clock },
    ],
  };
}
