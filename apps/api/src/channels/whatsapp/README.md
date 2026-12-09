# WhatsApp channel — API layer

Composition and HTTP entry points for the WhatsApp channel. The implementation and its
full wiring notes live in
[`packages/integrations/src/channels/whatsapp/README.md`](../../../../../packages/integrations/src/channels/whatsapp/README.md).

- `whatsapp-channel.module.ts` — `WhatsAppChannelModule.register(options)`; needs B's
  delivery repository, C's continuity port and a transport.
- `whatsapp-gateways.ts` — `WhatsAppInboundGateway.acceptCallback(request)` and
  `WhatsAppReplyGateway.sendReply(command)` for the case pipeline.
- `whatsapp-webhook.controller.ts` — `GET`/`POST /channels/whatsapp/webhook`. Requires
  `NestFactory.create(AppModule, { rawBody: true })` so signatures verify over raw bytes.
- `config.ts` — `readWhatsAppConfig(env)` and `selectTransport(mode)`; `disabled` is the
  default and sends nothing.
- `channel-package.ts` — the single import of the channel implementation; switch it to
  `@teekirol/integrations` once J exports the channel from that package entry.

Tests: `test/webhook.test.ts`, run with

```sh
node_modules/.bin/tsc -p apps/api/src/channels/whatsapp/tsconfig.test.json
node --test apps/api/src/channels/whatsapp/dist-test
```
