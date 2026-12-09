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
import { WebChatController } from './controller.js';
import { DEV_COMPANY_ID, DevelopmentChatGateway, type DevScenario } from './dev-gateway.js';
import {
  WEB_CHAT_CLAIM_GUARD,
  WEB_CHAT_CLOCK,
  WEB_CHAT_COMPANY_ID,
  WEB_CHAT_DELIVERY_REPOSITORY,
  WEB_CHAT_GATEWAY,
  WEB_CHAT_OUTBOUND_LEDGER,
  WEB_CHAT_SESSION_STORE,
  WEB_CHAT_TRANSPORT,
  type ChatCaseGateway,
  type ChatClock,
} from './ports.js';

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
  /**
   * The platform content gate. The pilot composition supplies it, which is what makes every
   * submission, reply and materialized field guarded. A composition that omits it still
   * compiles for local exploration, but it is not the pilot wiring and cannot pass the
   * release gate.
   */
  readonly guard?: WebContentGate;
  /**
   * The channel claim guard for outbound replies, composed with the same store, key and
   * clock as `guard`. Without it `sendChatReply` refuses every send, so a composition that
   * omits it delivers no reply rather than delivering unchecked content.
   */
  readonly claimGuard?: ChannelContentGuard;
}

const systemClock: ChatClock = { now: () => new Date().toISOString() };

@Module({})
export class WebChatModule {
  static forRoot(options: WebChatModuleOptions = {}): DynamicModule {
    const clock = options.clock ?? systemClock;
    const companyId = options.companyId ?? DEV_COMPANY_ID;

    const gateway =
      options.gateway ??
      new DevelopmentChatGateway({
        clock,
        companyId,
        ...(options.devScenario ? { scenario: options.devScenario } : {}),
        ...(options.devVerificationCode ? { verificationCode: options.devVerificationCode } : {}),
      });

    const providers: Provider[] = [
      { provide: WEB_CHAT_SESSION_STORE, useValue: options.sessions ?? new InMemoryChatSessionStore() },
      {
        provide: WEB_CHAT_DELIVERY_REPOSITORY,
        useValue: options.deliveries === undefined ? new InMemoryDeliveryRepository() : options.deliveries,
      },
      { provide: WEB_CHAT_TRANSPORT, useValue: options.transport ?? new RecordingChatTransport() },
      { provide: WEB_CHAT_OUTBOUND_LEDGER, useValue: options.replies ?? new InMemoryOutboundReplyLedger() },
      { provide: WEB_CHAT_CLOCK, useValue: clock },
      { provide: WEB_CHAT_COMPANY_ID, useValue: companyId },
      { provide: WEB_CHAT_GATEWAY, useValue: gateway },
      ...(options.guard === undefined
        ? []
        : [{ provide: WEB_CHAT_CONTENT_GATE, useValue: options.guard } satisfies Provider]),
      ...(options.claimGuard === undefined
        ? []
        : [{ provide: WEB_CHAT_CLAIM_GUARD, useValue: options.claimGuard } satisfies Provider]),
    ];

    // A composition that omits both guards is the bare development module: submissions are
    // admitted unchecked and no reply can be handed to a transport. Say so once, so the
    // fail-closed delivery is not mistaken for a transport fault.
    if (options.gateway === undefined && options.guard === undefined && options.claimGuard === undefined) {
      console.warn(
        'web chat: this is the unguarded development composition; submissions are not decided and no reply is delivered',
      );
    }

    return { module: WebChatModule, controllers: [WebChatController], providers };
  }
}