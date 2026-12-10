/**
 * WhatsApp channel adapter.
 *
 * Everything here is transport-independent until a `WhatsAppTransport` is supplied:
 * callbacks are authenticated, normalised to the shared `inbound-message` contract,
 * deduplicated, linked to a case only through a verification, and answered on the
 * conversation the customer is already in. See `README.md` in this directory for the
 * composition root wiring and the provider dependency.
 */

export * from './clock.js';
export * from './consent.js';
export * from './contracts.js';
export * from './continuity.js';
export * from './delivery.js';
export * from './http.js';
export * from '../intake.js';
export * from './ids.js';
export * from './inbound.js';
export * from './numbers.js';
export * from './outbound.js';
export * from './sha256.js';
export * from './signature.js';
export * from './templates.js';
export * from './transport.js';
export * from './webhook.js';
