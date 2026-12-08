/**
 * Voice channel HTTP surface.
 *
 * `VoiceChannelModule.forRoot({ adapter })` registers the provider callback route. The
 * adapter, repositories and speech providers are composed by the application root; see
 * `packages/integrations/src/channels/voice/README.md`.
 */

export * from './voice-http.js';
export * from './voice-channel.service.js';
export * from './voice-callback.controller.js';
export * from './voice-channel.module.js';
