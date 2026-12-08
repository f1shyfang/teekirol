/**
 * Web chat channel for the customer API.
 *
 * J registers `WebChatModule.forRoot()` in the application module; the routes live under
 * `/channels/web-chat` and mirror the `WebChatApi` interface the Remix route uses.
 */
export * from './ports.js';
export * from './controller.js';
export * from './module.js';
export * from './dev-gateway.js';
