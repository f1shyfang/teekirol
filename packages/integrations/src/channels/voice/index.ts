/**
 * Australian voice channel.
 *
 * Provider-neutral callback handling, speech ports and persisted disconnect recovery
 * for inbound calls to provisioned Australian local numbers. See `README.md` in this
 * directory for the composition the API service needs.
 */

export * from './types.js';
export * from './signature.js';
export * from './authorization.js';
export * from './transcript.js';
export * from './session.js';
export * from './consent.js';
export * from './normalize.js';
// The reply scope guard and its receipt are public. The unchecked
// `speakOutboundMessage` and its input stay private to the guarded adapter.
export { assertVoiceReplyScope, type VoiceReplyReceipt } from './reply.js';
export { VoiceChannelScopeError } from './types.js';
export * from './adapter.js';
export * from './fixtures.js';
