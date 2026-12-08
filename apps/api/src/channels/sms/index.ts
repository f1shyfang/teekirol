/**
 * SMS channel wiring for the API.
 *
 * The package subpath `@teekirol/integrations/channels/sms` owns the provider-neutral
 * workflow; this directory owns what a Nest process adds: the HTTP callback surface, the
 * runtime MAC, configuration and the in-process replay guard. Nothing here sends a live SMS
 * or holds a provider credential — the transport and secrets are supplied by the
 * composition root.
 */

export * from './sms-callback.controller.js';
export * from './sms-channel.module.js';
export * from './sms-channel-config.js';
export * from './sms-replay-guard.js';
export * from './node-crypto-hmac.js';
