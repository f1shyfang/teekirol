import { DynamicModule, Module } from '@nestjs/common';

import type { ChannelContentGuard } from '@teekirol/guardrails';

import type {
  CaseContinuityPort,
  Clock,
  InboundDeliveryRepository,
  InboundIntakeConsumer,
  SentLedger,
  WhatsAppTemplateCatalog,
  WhatsAppTransport,
} from './channel-package.js';
import {
  createNumberRegistry,
  createWhatsAppInboundService,
  createWhatsAppReplyService,
  systemClock,
} from './channel-package.js';
import { selectTransport, type WhatsAppChannelConfig } from './config.js';
import {
  WHATSAPP_CHANNEL_OPTIONS,
  WHATSAPP_CLOCK,
  WHATSAPP_INBOUND_SERVICE,
  WHATSAPP_REPLY_SERVICE,
} from './tokens.js';
import { WhatsAppInboundGateway, WhatsAppReplyGateway } from './whatsapp-gateways.js';
import { WhatsAppWebhookController } from './whatsapp-webhook.controller.js';

/**
 * Composition for the WhatsApp channel.
 *
 * J registers this module with the two ports it cannot own here — the persistence
 * delivery repository (B) and the identity continuity port (C) — plus a transport.
 * Without a transport the channel keeps the disabled one and sends nothing.
 *
 * ```ts
 * // apps/api composition root
 * const { config, issues } = readWhatsAppConfig(process.env);
 * WhatsAppChannelModule.register({
 *   config,
 *   deliveries: persistenceDeliveries,        // B
 *   continuity: identityContinuity,          // C
 *   transport: providerTransport,            // J / provider
 * });
 * ```
 *
 * The delivery repository is required on purpose: an in-memory fallback would lose the
 * duplicate key on restart and a provider retry would create a second case event.
 */

export interface WhatsAppChannelModuleOptions {
  readonly config: WhatsAppChannelConfig;
  /** B's unique-key delivery repository. */
  readonly deliveries: InboundDeliveryRepository;
  /** C's verified case-continuity lookup. Defaults to "every delivery starts a new request". */
  readonly continuity?: CaseContinuityPort;
  /**
   * The durable consumer of an admitted customer message, normally the case store's inbound
   * message boundary.
   *
   * The channel records an intake as finished only after this consumer commits the message, and
   * the commit is idempotent for the stable message identity, so a batch that fails part-way
   * resumes without a second downstream effect. Without one, nothing is completed and a provider
   * retry returns the same admitted message from the checkpoint: correct, but a deployment that
   * composes this channel normally supplies the consumer.
   */
  readonly consumer?: InboundIntakeConsumer;
  /** Defaults to the transport the config mode selects (disabled unless `fixture`). */
  readonly transport?: WhatsAppTransport;
  readonly sentLedger?: SentLedger;
  readonly clock?: Clock;
  /** Provider reply window; WhatsApp allows free-form replies for 24 hours. */
  readonly replyWindowHours?: number;
  /**
   * The platform content guard. Without one the module still boots but refuses every item
   * and every send, which is the fail-closed behaviour a deployment without a guard needs.
   */
  readonly guard?: ChannelContentGuard;
  /** Approved template catalogue; a template reply is refused without one. */
  readonly templates?: WhatsAppTemplateCatalog;
}

@Module({})
export class WhatsAppChannelModule {
  static register(options: WhatsAppChannelModuleOptions): DynamicModule {
    if (options.deliveries === undefined) {
      throw new TypeError(
        'WhatsAppChannelModule.register requires a delivery repository: duplicate delivery must be decided by the database',
      );
    }
    return {
      module: WhatsAppChannelModule,
      controllers: [WhatsAppWebhookController],
      providers: [
        { provide: WHATSAPP_CHANNEL_OPTIONS, useValue: options },
        { provide: WHATSAPP_CLOCK, useValue: options.clock ?? systemClock() },
        {
          provide: WHATSAPP_INBOUND_SERVICE,
          useFactory: (resolved: WhatsAppChannelModuleOptions) =>
            createWhatsAppInboundService({
              numbers: createNumberRegistry(resolved.config.numbers),
              deliveries: resolved.deliveries,
              continuity: resolved.continuity,
              appSecret: resolved.config.appSecret,
              verifyToken: resolved.config.verifyToken,
              ...(resolved.guard === undefined ? {} : { guard: resolved.guard }),
              ...(resolved.consumer === undefined ? {} : { consumer: resolved.consumer }),
            }),
          inject: [WHATSAPP_CHANNEL_OPTIONS],
        },
        {
          provide: WHATSAPP_REPLY_SERVICE,
          useFactory: (resolved: WhatsAppChannelModuleOptions) =>
            createWhatsAppReplyService({
              transport: resolved.transport ?? selectTransport(resolved.config.transportMode),
              ledger: resolved.sentLedger,
              clock: resolved.clock,
              windowHours: resolved.replyWindowHours,
              ...(resolved.guard === undefined ? {} : { guard: resolved.guard }),
              ...(resolved.templates === undefined ? {} : { templates: resolved.templates }),
            }),
          inject: [WHATSAPP_CHANNEL_OPTIONS],
        },
        WhatsAppInboundGateway,
        WhatsAppReplyGateway,
      ],
      exports: [WhatsAppInboundGateway, WhatsAppReplyGateway, WHATSAPP_INBOUND_SERVICE, WHATSAPP_REPLY_SERVICE],
    };
  }
}
