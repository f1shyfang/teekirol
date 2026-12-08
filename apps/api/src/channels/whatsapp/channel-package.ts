/**
 * The single place the API layer reaches into the WhatsApp channel implementation.
 *
 * `@teekirol/integrations` exports nothing from its package entry yet: the shared barrel
 * (`packages/integrations/src/index.ts`) and the workspace manifests are owned by the
 * integration assignment (J). Until J adds
 *
 *   export * from './channels/whatsapp/index.js';
 *
 * this file imports the built channel entry directly. When that line lands, change the
 * specifier below to `@teekirol/integrations` — no other file in this directory imports
 * across the package boundary.
 */

export {
  claimsVerifiedResolution,
  createFixtureTransport,
  createInMemoryDeliveryRepository,
  createInMemorySentLedger,
  createNumberRegistry,
  createUnconfiguredTransport,
  createWhatsAppInboundService,
  createWhatsAppReplyService,
  deliveryKey,
  evaluateChannelConsent,
  readHeaderValue,
  signCallbackBody,
  systemClock,
  verifyCallbackSignature,
  verifySubscriptionHandshake,
} from '@teekirol/integrations/dist/channels/whatsapp/index.js';

export type {
  AcceptedInbound,
  CaseContinuityPort,
  ChannelAddress,
  Clock,
  Consent,
  ConsentDecision,
  ContinuityDecision,
  IgnoredProviderEvent,
  InboundDeliveryRepository,
  InMemoryDeliveryRepository,
  InboundMessage,
  InboundOutcome,
  OutboundMessage,
  RawCallbackRequest,
  ReplyConversation,
  ReplyOutcome,
  SendReplyCommand,
  SentLedger,
  SentReplyRecord,
  SubscriptionHandshake,
  WhatsAppBusinessNumber,
  WhatsAppInboundService,
  WhatsAppNumberRegistry,
  WhatsAppReplyService,
  WhatsAppSendRequest,
  WhatsAppSendResult,
  WhatsAppTransport,
} from '@teekirol/integrations/dist/channels/whatsapp/index.js';
