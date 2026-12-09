import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import {
  InMemoryChatSessionStore,
  InMemoryDeliveryRepository,
  InMemoryOutboundReplyLedger,
  RecordingChatTransport,
  type ChatSessionStore,
  type OutboundChatTransport,
  type OutboundReplyLedger,
} from '@teekirol/integrations';
import type { InboundDeliveryRepository } from '@teekirol/shared-types';

import { WebChatController } from './controller.js';
import { DEV_COMPANY_ID, DevelopmentChatGateway, type DevScenario } from './dev-gateway.js';
import {
  WEB_CHAT_CLOCK,
  WEB_CHAT_COMPANY_ID,
  WEB_CHAT_COORDINATION,
  WEB_CHAT_DELIVERY_REPOSITORY,
  WEB_CHAT_GATEWAY,
  WEB_CHAT_OUTBOUND_LEDGER,
  WEB_CHAT_SESSION_STORE,
  WEB_CHAT_TRANSPORT,
  type ChatCaseGateway,
  type ChatClock,
  type ChatCoordinationPanel,
} from './ports.js';
import { WebChatCoordinationController } from './coordination.controller.js';
import {
  COORDINATION_CLOCK,
  COORDINATION_CUSTOMER_PORT,
  COORDINATION_SERVICE,
  COORDINATION_SESSION_STORE,
  type CoordinationCustomerPort,
} from '../../coordination/ports.js';
import type { CoordinationService } from '../../coordination/service.js';

/**
 * Registers the customer web chat channel with the API.
 *
 * J imports `WebChatModule.forRoot({...})` into the application module and passes the
 * implementations owned by B (sessions, deliveries, transcript), C–F (the case gateway) and
 * E (reply transport). With no arguments it wires the in-memory development adapters, so
 * the routes run locally and the channel can be tested before those assignments land.
 */

export interface WebChatModuleOptions {
  /** Durable session store. Defaults to an in-memory store. */
  readonly sessions?: ChatSessionStore;
  /** Pass null when the gateway owns durable deduplication. */
  readonly deliveries?: InboundDeliveryRepository | null;
  /** Where an outbound reply is delivered; for web chat this records it for the transcript. */
  readonly transport?: OutboundChatTransport;
  /** Guards against sending the same reply twice after a retry. */
  readonly replies?: OutboundReplyLedger;
  readonly clock?: ChatClock;
  /** Company the routes serve when a deployment has one tenant. */
  readonly companyId?: string;
  /** Case, identity, policy, execution and AI work. Defaults to the scripted development gateway. */
  readonly gateway?: ChatCaseGateway;
  /** Development only: which booking outcome the scripted gateway produces. */
  readonly devScenario?: DevScenario;
  /** Development only: the one-time code the scripted gateway accepts. */
  readonly devVerificationCode?: string;
  /** The outreach inquiry panel. Omitted when the team flow is not configured. */
  readonly coordination?: {
    readonly panel: ChatCoordinationPanel;
    readonly service: CoordinationService;
    readonly customer: CoordinationCustomerPort;
  };
}

const systemClock: ChatClock = { now: () => new Date().toISOString() };

@Module({})
export class WebChatModule {
  static forRoot(options: WebChatModuleOptions = {}): DynamicModule {
    const clock = options.clock ?? systemClock;
    const companyId = options.companyId ?? DEV_COMPANY_ID;
    // One session store per module: the chat routes and the coordination routes must resolve
    // the same session, so the store is created once and provided under both tokens.
    const sessions = options.sessions ?? new InMemoryChatSessionStore();

    const gateway =
      options.gateway ??
      new DevelopmentChatGateway({
        clock,
        companyId,
        ...(options.devScenario ? { scenario: options.devScenario } : {}),
        ...(options.devVerificationCode ? { verificationCode: options.devVerificationCode } : {}),
      });

    const providers: Provider[] = [
      { provide: WEB_CHAT_SESSION_STORE, useValue: sessions },
      {
        provide: WEB_CHAT_DELIVERY_REPOSITORY,
        useValue: options.deliveries === undefined ? new InMemoryDeliveryRepository() : options.deliveries,
      },
      { provide: WEB_CHAT_TRANSPORT, useValue: options.transport ?? new RecordingChatTransport() },
      { provide: WEB_CHAT_OUTBOUND_LEDGER, useValue: options.replies ?? new InMemoryOutboundReplyLedger() },
      { provide: WEB_CHAT_CLOCK, useValue: clock },
      { provide: WEB_CHAT_COMPANY_ID, useValue: companyId },
      { provide: WEB_CHAT_GATEWAY, useValue: gateway },
      ...(options.coordination === undefined
        ? []
        : [
            { provide: WEB_CHAT_COORDINATION, useValue: options.coordination.panel },
            { provide: COORDINATION_SERVICE, useValue: options.coordination.service },
            { provide: COORDINATION_CUSTOMER_PORT, useValue: options.coordination.customer },
            { provide: COORDINATION_SESSION_STORE, useValue: sessions },
            { provide: COORDINATION_CLOCK, useValue: clock },
          ]),
    ];

    return {
      module: WebChatModule,
      controllers:
        options.coordination === undefined
          ? [WebChatController]
          : [WebChatController, WebChatCoordinationController],
      providers,
    };
  }
}
