/**
 * Deterministic platform guardrails.
 *
 * This package decides what the platform does with one logical candidate before content is
 * admitted or an effect is allowed: size limits, content redaction and refusal, the booking
 * mutation ceiling and its authoritative quote binding, and challenge limits. It is pure
 * except for the storage ports it is handed; nothing reads the environment, the clock or a
 * random source on its own.
 *
 * Later passes compose these entry points behind the web, channel-adapter and Python
 * boundaries. The wire contracts live in `@teekirol/shared-types` so another runtime can
 * validate the same decision documents.
 */

export * from './ids.js';
export * from './limits.js';
export * from './detectors.js';
export * from './settings.js';
export * from './content.js';
export * from './booking.js';
export * from './challenge.js';
export * from './challenge-decisions.js';
export * from './decision.js';
export * from './binding.js';
export * from './boundary.js';
export * from './ports.js';
export * from './local-store.js';
export * from './service.js';
export * from './channel.js';
export * from './outbound-projection.js';
export * from './legacy-sanitation.js';
