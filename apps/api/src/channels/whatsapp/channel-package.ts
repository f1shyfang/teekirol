/**
 * The single place the API layer reaches into the WhatsApp channel implementation.
 *
 * It imports the `@teekirol/integrations/channels/whatsapp` subpath, which is the channel's
 * own barrel. The package root stays booking-only: the channel barrels export colliding names
 * (`FIXTURE_SECRET`, `InMemoryDeliveryRepository`, `signCallbackBody`), so re-exporting them
 * all from one entry is a compile error, and resolving it would pick one channel's declaration
 * over another's. No other file in this directory imports across the package boundary.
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
} from '@teekirol/integrations/channels/whatsapp';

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
  InboundIntakeConsumer,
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
  WhatsAppTemplateCatalog,
  WhatsAppTransport,
} from '@teekirol/integrations/channels/whatsapp';
