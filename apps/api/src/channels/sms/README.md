# SMS channel API wiring

The provider-neutral workflow lives in `@teekirol/integrations/dist/channels/sms`; read
`packages/integrations/src/channels/sms/README.md` first. This directory adds what a Nest
process owns.

| File | Purpose |
|---|---|
| `sms-callback.controller.ts` | `POST /channels/sms/callbacks/:endpointId`. Reads the raw body, calls the workflow, maps the result to an HTTP acknowledgement. |
| `sms-channel.module.ts` | `createSmsChannelModule({ workflow, clock })` — an unregistered dynamic module, for `AppModule` to import. |
| `sms-channel-config.ts` | `defineSmsChannelConfig` validation plus the endpoint directory and secret resolver built from it. |
| `sms-replay-guard.ts` | `createInMemoryReplayGuard` — per process; a shared store is needed beyond one replica. |
| `node-crypto-hmac.ts` | The real HMAC-SHA256 behind the `SmsHmac` port. |

## Steps for the composition root

1. Add `@teekirol/integrations` (and `@teekirol/shared-types`) to `apps/api/package.json`,
   and `@teekirol/shared-types` to `packages/integrations/package.json`.
2. `NestFactory.create(AppModule, { rawBody: true })` in `main.ts`. Without it every callback
   is refused with `missing_raw_body` — the adapter will not verify a body it cannot see
   byte for byte.
3. Build the workflow: `new SmsChannelWorkflow({ provider, transport, clock, ids, endpoints,
   secrets, hmac: nodeCryptoHmac, replay, conversation, ledger })`, using
   `createRepositoryDeliveryLedger` with B's `TransactionalRepository` and the conversation
   port supplied by the case/AI/policy/execution composition.
4. Register `createSmsChannelModule({ workflow, clock })` in `AppModule`.
5. Keep the health endpoint untouched: this module adds one controller and no global hooks.

Nothing in this directory sends a live SMS, reads an environment variable or holds a
credential. The transport and the signing secrets arrive from the composition root.

## Verification

```sh
npx tsc -p apps/api/tsconfig.json
node --test apps/api/dist/channels/sms/test/
```

The tests start a real Nest application on an ephemeral port with `rawBody: true` and post
signed callbacks over HTTP, covering an accepted message with its reply, a duplicate
delivery, a bad signature, a replayed nonce, an unknown endpoint, a body without a raw body,
and a delivery receipt. They also pin `node:crypto` HMAC-SHA256 to the RFC 4231 vectors.
