/**
 * WhatsApp channel wiring for the API service.
 *
 * `WhatsAppChannelModule.register(options)` — dynamic module; supplies the webhook
 * controller and the two gateways below.
 * `WhatsAppInboundGateway.acceptCallback(request)` — authenticated, deduplicated inbound
 * deliveries for the case pipeline.
 * `WhatsAppReplyGateway.sendReply(command)` — the customer reply port.
 * `readWhatsAppConfig(env)` — configuration plus a list of missing values to report at
 * startup; nothing sends until a transport is supplied.
 */

export * from './channel-package.js';
export * from './config.js';
export * from './tokens.js';
export * from './whatsapp-channel.module.js';
export * from './whatsapp-gateways.js';
export * from './whatsapp-webhook.controller.js';
