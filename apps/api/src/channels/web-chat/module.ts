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
import type { ChannelContentGuard } from '@teekirol/guardrails';

import { WEB_CHAT_CONTENT_GATE, type WebContentGate } from '../../guardrails/content-gate.js';
import { createStandaloneReplyPublication } from '../../guardrails/transcript-writer.js';
import { WebChatController } from './controller.js';
import { DEV_COMPANY_ID, DevelopmentChatGateway, type DevScenario } from './dev-gateway.js';
import {
  WEB_CHAT_CLAIM_GUARD,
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
 * E (reply transport).
 *
 * Both platform guards are required. A normal deployment supplies the composed content gate
 * and claim guard; the development composition supplies the same two over an in-memory store.
 * `forRoot` refuses to build without either, and the controller fails closed on every content
 * route as well, so there is no composition in which a submission is admitted, a reply is
 * published or a stored value is rendered without a decision.
 *
 * The scripted development gateway is synthetic state, so it is not a fallback: it is composed
 * only when a caller passes `developmentFixture: true` instead of a case gateway, and never in a
 * production process.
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
  /** Case, identity, policy, execution and AI work. Required unless the fixture composition is opted into. */
  readonly gateway?: ChatCaseGateway;
  /**
   * Development only: opt into the scripted gateway when no `gateway` is supplied.
   *
   * The scripted gateway holds synthetic booking and verification state, so it is never a
   * default. Without this flag and without a gateway the module refuses to build, and with
   * `NODE_ENV=production` it refuses the synthetic composition even when the flag is set.
   */
  readonly developmentFixture?: boolean;
  /** Development only: which booking outcome the scripted gateway produces. */
  readonly devScenario?: DevScenario;
  /** Development only: the one-time code the scripted gateway accepts. */
  readonly devVerificationCode?: string;
  /**
   * The platform content gate. It admits every submission, reviews every materialized field
   * and holds the admitted content intake reads back. Required: without it the routes cannot
   * decide anything.
   */
  readonly guard: WebContentGate;
  /**
   * The channel claim guard for outbound replies, composed with the same store, key and
   * clock as `guard`. Required: without it no reply is delivered.
   */
  readonly claimGuard: ChannelContentGuard;
  /** The outreach inquiry panel. Omitted when the team flow is not configured. */
  readonly coordination?: {
    readonly panel: ChatCoordinationPanel;
    readonly service: CoordinationService;
    readonly customer: CoordinationCustomerPort;
  };
}

const systemClock: ChatClock = { now: () => new Date().toISOString() };

/**
 * The scripted gateway, composed only on an explicit development opt-in.
 *
 * `forRoot` has no default case gateway: a composition that forgets to pass one fails to build
 * rather than serving synthetic bookings, and a production process refuses this composition even
 * when a configuration still asks for it. The gateway repeats the fixture check on construction.
 */
function fixtureGateway(
  options: WebChatModuleOptions,
  wiring: {
    readonly clock: ChatClock;
    readonly companyId: string;
    readonly sessions: ChatSessionStore;
  },
): DevelopmentChatGateway {
  if (options.developmentFixture !== true) {
    throw new Error(
      'web chat: no case gateway was supplied; pass `gateway`, or opt into the scripted development gateway with developmentFixture: true',
    );
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'web chat: the scripted development gateway cannot be composed in production; supply a case gateway',
    );
  }
  return new DevelopmentChatGateway({
    developmentFixture: true,
    clock: wiring.clock,
    companyId: wiring.companyId,
    // The development gateway reads the admitted content from the same gate the route used,
    // and links each message to its case through the same append-only ledger.
    guard: options.guard,
    // The simulated transcript is what the customer reads, so its replies are published
    // under the same body and field decisions a durable reply gets.
    publication: createStandaloneReplyPublication({ gate: options.guard }),
    sessions: wiring.sessions,
    ...(options.devScenario ? { scenario: options.devScenario } : {}),
    ...(options.devVerificationCode ? { verificationCode: options.devVerificationCode } : {}),
  });
}

@Module({})
export class WebChatModule {
  static forRoot(options: WebChatModuleOptions): DynamicModule {
    // A missing guard is a composition fault, not a degraded mode: refuse to build rather
    // than serve routes that would have to pass content through unchecked.
    if (options.guard === undefined || options.claimGuard === undefined) {
      throw new Error(
        'web chat: both the content gate and the channel claim guard are required to register the routes',
      );
    }
    const clock = options.clock ?? systemClock;
    const companyId = options.companyId ?? DEV_COMPANY_ID;
    // One session store per module: the chat routes and the coordination routes must resolve
    // the same session, so the store is created once and provided under both tokens.
    const sessions = options.sessions ?? new InMemoryChatSessionStore();

    // No fixture gateway by default: the composition is named explicitly or not at all.
    const gateway = options.gateway ?? fixtureGateway(options, { clock, companyId, sessions });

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
      { provide: WEB_CHAT_CONTENT_GATE, useValue: options.guard },
      { provide: WEB_CHAT_CLAIM_GUARD, useValue: options.claimGuard },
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
