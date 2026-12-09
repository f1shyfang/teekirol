# WhatsApp channel

Inbound WhatsApp messages are authenticated, normalised to the shared
`inbound-message` contract, deduplicated and linked to a case only through a completed
verification. Outbound replies go back on the conversation the customer is already in,
and a reply that would use another channel or address needs explicit customer consent.

Everything in this directory is transport-independent until a `WhatsAppTransport` is
supplied. Nothing here performs a network call and there is no provider client yet: see
[Provider dependency](#provider-dependency).

## What the adapter guarantees

| Rule | Where |
|---|---|
| A callback without a valid `X-Hub-Signature-256` creates no delivery, no case event and no reply. | `signature.ts`, `inbound.ts` |
| The deduplication key is `(company, channel, endpoint, address, deliveryId)`, decided by `InboundDeliveryRepository.recordDelivery`; a repeat returns `duplicate` and stops. The endpoint is the provisioned number, so the same provider id issued to two of a company's numbers is two deliveries. | `inbound.ts`, `delivery.ts` |
| A duplicate inside one callback is dropped before anything is written (contract check `unique_channel_delivery`). | `inbound.ts` |
| The company comes from the configured business number, never from the payload; an unknown number is rejected. | `numbers.ts`, `webhook.ts` |
| `caseId` is only set from a continuity answer that cites a completed verification; anything less withholds the link and asks for identity. | `inbound.ts`, `continuity.ts` |
| A reply to another address or channel requires a granted `Consent` with an id and capture time. | `consent.ts`, `outbound.ts` |
| A free-form reply is only sent inside the provider's 24-hour window; otherwise an approved template is required. | `outbound.ts` |
| A repeated outbound `messageId` replays the recorded provider message id instead of messaging twice. | `outbound.ts` |
| Every emitted document is validated against the shared schema before it leaves the adapter. | `webhook.ts`, `outbound.ts` |

Provider message ids that would not satisfy the contract's `deliveryId` pattern are mapped
to `wa-<sha256 of the id>`, so a delivery is never dropped for its punctuation and dedup
stays stable. Message ids are derived from the delivery key (`ids.ts`), so a retried
callback maps to the same record.

## Interfaces J needs

### Inbound — `packages/integrations/src/channels/whatsapp`

`createWhatsAppInboundService(options)` returns a `WhatsAppInboundService`:

| Method | Semantics |
|---|---|
| `acceptCallback(request: RawCallbackRequest): Promise<InboundOutcome>` | Authenticates, normalises, deduplicates, resolves continuity. Returns `callback_rejected` (`unauthenticated`, `invalid_payload`, `unsupported_method`) or `processed` with `accepted`, `duplicates`, `rejected`, `ignored`. `processed` is the only outcome that may create case events. |
| `handshake(request: RawCallbackRequest): SubscriptionHandshake` | The `GET` subscription check. Returns the challenge or a refusal reason; writes nothing. |

`RawCallbackRequest` is `{ method, headers, query, rawBody, receivedAt }`. `rawBody` must
be the exact bytes received — a re-serialised body cannot match the signature.

`AcceptedInbound` carries `message` (validated `InboundMessage`), `number`,
`deliveryKey`, `continuity`, and two flags:

- `requiresVerification` — the customer appears to continue a case that is not verified on
  this channel. Run C's verification flow before disclosing anything or taking an action.
- `continuityFailed` — the identity port could not be consulted; the adapter failed closed
  to `new_request` and linked nothing.

### Outbound

`createWhatsAppReplyService(options)` returns a `WhatsAppReplyService`:

| Method | Semantics |
|---|---|
| `sendReply(command: SendReplyCommand): Promise<ReplyOutcome>` | Sends one customer reply. `command` is `{ outbound, conversation, consent? }`. `sent` returns the document with `status: 'sent'` and `replayed`; `rejected` names the reason: `invalid_document`, `not_queued`, `company_mismatch`, `channel_not_owned`, `consent_required`, `template_required`, `transport_unconfigured`, `transport_failed`. |

`conversation` is `{ business, customer, lastInboundAt? }`: the business number the
customer messaged, their address, and when they last wrote (the reply-window anchor). A
reply addressed to another channel returns `channel_not_owned` with the consent decision
attached — hand it to that channel's adapter. `consent_required` with
`consent_not_requested` means ask the customer before sending elsewhere.

### Ports to supply

| Port | Owner | Default here |
|---|---|---|
| `InboundDeliveryRepository` (shared contract) | B | none in the API layer; the module refuses to register without one. An in-memory implementation (`createInMemoryDeliveryRepository`) exists for fixtures and tests only. |
| `CaseContinuityPort` | C | `createNewRequestContinuity()` — never links a case. |
| `InboundIntakeConsumer` (shared channel port) | J / case pipeline | `createRepositoryIntakeConsumer(...)` over the store's `recordInbound`, or any consumer that commits idempotently for `messageId`. Without one nothing is completed and every retry returns the admitted message. |
| `WhatsAppTransport` | J / provider | `createUnconfiguredTransport()` — every send fails closed with `not_configured`. |
| `Clock` | J or default | `systemClock()`. |
| `SentLedger` | optional | `createInMemorySentLedger()`; supply a durable ledger to keep replay protection across restarts. |

### API layer — `apps/api/src/channels/whatsapp`

| Export | Semantics |
|---|---|
| `WhatsAppChannelModule.register(options)` | Dynamic module: registers `WhatsAppWebhookController` (`GET`/`POST /channels/whatsapp/webhook`) and the gateways. `options` is `{ config, deliveries, continuity?, consumer?, transport?, sentLedger?, clock?, replyWindowHours? }`. Throws if `deliveries` is missing. |
| `WhatsAppInboundGateway.acceptCallback(request)` | Thin wrapper the case pipeline uses for inbound deliveries. |
| `WhatsAppInboundGateway.handshake(request)` | Subscription handshake. |
| `WhatsAppReplyGateway.sendReply(command)` | The customer reply port; call after the execution result is known. |
| `readWhatsAppConfig(env)` | Returns `{ config, issues }`. `issues` are startup warnings; missing values fail closed per request. |
| `selectTransport(mode)` | `disabled` (default) or `fixture`. |

## Wiring checklist for J

1. `packages/integrations/package.json`: add `"@teekirol/shared-types": "workspace:*"` and a
   test script, for example
   `"test": "tsc -p src/channels/whatsapp/tsconfig.test.json && node --test src/channels/whatsapp/dist-test/test"`.
2. `packages/integrations/src/index.ts`: add
   `export * from './channels/whatsapp/index.js';`
3. `apps/api/package.json`: add `"@teekirol/integrations": "workspace:*"`.
4. `apps/api/src/channels/whatsapp/channel-package.ts`: change the single import specifier
   from `@teekirol/integrations/dist/channels/whatsapp/index.js` to `@teekirol/integrations`.
   It is the only cross-package import in this directory.
5. `apps/api/src/main.ts`: `NestFactory.create(AppModule, { rawBody: true })`, then register
   `WhatsAppChannelModule.register({ config, deliveries, continuity, transport })`.
6. Environment: `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_COMPANY_ID`,
   `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_DISPLAY_NUMBER`, `WHATSAPP_TRANSPORT`
   (`disabled` or `fixture`). Add them to `.env.example`.
7. Case pipeline: supply `consumer` so an admitted item is committed durably before its intake
   is recorded as complete — normally `createRepositoryIntakeConsumer(scope.messages)` inside the
   store's transaction. Take `accepted[].message` into the case/identity flow; on
   `requiresVerification` run C's verification before any disclosure. A `duplicate` means the
   message is already downstream under the `messageId` it reports, and without a consumer the
   checkpoint stays `pending` so a retry returns the same admitted message. After execution,
   call `WhatsAppReplyGateway.sendReply({ outbound, conversation })` with the conversation
   from the accepted inbound message.
8. Build order: turbo `typecheck` depends on `^build`, which relies on the dependency
   declared in step 3 so the built channel entry exists before `apps/api` compiles.

## Provider dependency

Not implemented, and deliberately so — these need a provider client, credentials, an
approved template and sandbox evidence, which are pilot-owner and J decisions:

- a live `WhatsAppTransport` (send a text or template through the Cloud API);
- media download, transcription and attachment replies (voice notes and images are
  currently ignored with `unsupported_message_type`);
- template creation and approval status, and the business display-name/heartbeat fields;
- provider rate limits, retry-after handling, and webhook redelivery timing;
- the `WABA`/business verification steps for a real business number.

The transport contract is `send(request): Promise<WhatsAppSendResult>` with
`request = { companyId, caseId, business, to, content, correlationId }`. `correlationId` is
the outbound `messageId`, so a provider-side idempotency key is available. A failed send
must report `code` (`not_configured`, `provider_error`, `rate_limited`,
`invalid_request`) and whether it is retryable; the channel surfaces that as
`transport_unconfigured` or `transport_failed` and records nothing, so a retry stays
possible.

## Verification

Fixture evidence only — no real provider or customer was contacted.

```sh
# contracts must be built once so this package can resolve @teekirol/shared-types
node_modules/.bin/tsc -p packages/shared-types/tsconfig.json
node_modules/.bin/tsc -p packages/integrations/tsconfig.json --noEmit
node_modules/.bin/tsc -p packages/integrations/src/channels/whatsapp/tsconfig.test.json
node --test packages/integrations/src/channels/whatsapp/dist-test/test
node_modules/.bin/tsc -p apps/api/tsconfig.json --noEmit          # needs the channel entry built
node_modules/.bin/tsc -p apps/api/src/channels/whatsapp/tsconfig.test.json
node --test apps/api/src/channels/whatsapp/dist-test
```

The package suite covers signed and unsigned callbacks, tampered bodies, an unconfigured
app secret, the handshake, payload mapping against the shared schema, duplicate delivery
through the repository and inside one callback, an unmapped provider id, ignored receipts
and unsupported message types, an unknown business number, empty text and an unusable
sender, continuity linked only through a verification, and the outbound path: a confirmed
reply, a pending update, another channel, consent withheld, replayed send, missing
transport, invalid document, company mismatch, the reply window, and a retry after a
transport failure.

## Caveats

- The API must be created with `rawBody: true`. Without it the controller sees only a
  parsed body, cannot verify the signature and refuses every callback with 401.
- Test files live under `src`, so the package build excludes `src/**/*.test.ts` and the
  test script compiles the whole of `src` into `dist-test` instead.
- The tests use the package's `@types/node` devDependency for the Node built-ins they use.
- `sentLedger` is in memory by default: replay protection for outbound replies does not
  survive a restart. Use a durable ledger for that.
