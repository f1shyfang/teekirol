/**
 * External service adapters, provider ports and channel transports.
 *
 * The families that were already on the package root stay here: the booking connector
 * (G-booking), the verification provider boundary and fixtures (C/G), and the web chat
 * channel adapter (H-chat) that the pilot's API and Remix route import from
 * `@teekirol/integrations`.
 *
 * The refund, card-replacement and email, SMS, voice and WhatsApp families are published as
 * package subpaths — `./refund`, `./card-replacement` and `./channels/{email,sms,voice,whatsapp}`
 * — instead of being re-exported here. Their barrels export colliding names (`FIXTURE_SECRET`,
 * `FIXTURE_COMPANY_ID`, `InMemoryDeliveryRepository`, `signCallbackBody`), so re-exporting them
 * all from here is a compile error (TS2308), and resolving it means choosing one channel's
 * declaration over another's for names that are not interchangeable. Add a family by adding an
 * entry to `exports` in `package.json` and importing the subpath.
 */
export * from './booking/index.js';
export * from './identity/index.js';
export * from './channels/web-chat/index.js';
// Transport helpers every channel shares. The bounded callback reader has no provider types
// and no colliding names, so it belongs on the root rather than a channel subpath.
export * from './http/index.js';
