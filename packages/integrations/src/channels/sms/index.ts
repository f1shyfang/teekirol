/**
 * SMS channel: provider-neutral inbound callbacks and replies.
 *
 * Assignment H-SMS owns this directory. It normalises provider callbacks to the versioned
 * contracts in `@teekirol/shared-types`, authenticates them, deduplicates delivery and
 * sends replies — with explicit consent for anything beyond the conversation, and without
 * ever treating a phone number as account authority.
 *
 * The provider boundary (`SmsProviderAdapter`) is separate from the product decisions
 * (`SmsChannelWorkflow`, `assessOutboundReply`, `evaluateSmsConsent`), so a second vendor
 * means one more adapter and no new consent or identity code. Consumers should import this
 * barrel; `README.md` documents the ports the composition root supplies.
 */

export * from './types.js';
export * from './ports.js';
export * from './signature.js';
export * from './normalize.js';
export * from './consent.js';
export * from './content.js';
export * from './reply.js';
export * from './dedupe.js';
export * from './workflow.js';
export * from './ack.js';
export * from './fixture.js';
