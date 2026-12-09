/**
 * The shared contract documents this channel consumes, re-exported here so a consumer
 * (the API composition root) depends on this package alone.
 *
 * These are the authoritative definitions from `@teekirol/shared-types`; nothing is
 * redefined or narrowed. Use them rather than restating message shapes.
 */

export {
  claimsVerifiedResolution,
  deliveryKey,
  inboundMessageBatchSchema,
  inboundMessageSchema,
  outboundMessageSchema,
} from '@teekirol/shared-types';

export type {
  Channel,
  ChannelAddress,
  Consent,
  DeliveryOutcome,
  InboundDeliveryRepository,
  InboundMessage,
  InboundMessageBatch,
  OutboundMessage,
  RecordInboundDeliveryInput,
  ResolutionClaim,
} from '@teekirol/shared-types';
