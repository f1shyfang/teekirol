/**
 * External service adapters, provider ports and channel transports.
 *
 * One entry point for the composition root (assignment J): the booking connector
 * (G-booking), the verification provider boundary and fixtures (C/G), and the web chat
 * channel adapter (H-chat). Each directory also has a package subpath export.
 */
export * from './booking/index.js';
export * from './identity/index.js';
export * from './channels/web-chat/index.js';
