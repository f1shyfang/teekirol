# SMS channel (assignment H-SMS)

Provider-neutral inbound SMS callbacks and outbound replies for the teekirol concierge.

```text
packages/integrations/src/channels/sms   this directory — the provider-neutral channel
apps/api/src/channels/sms                Nest callbacks, runtime MAC, configuration
```

No provider is selected and nothing here sends a live SMS. The only transport is the
fixture described below, which runs in process. Wiring a vendor means writing one
`SmsProviderAdapter`; the consent, identity and deduplication rules must not change.

## What one callback does

1. **Endpoint.** `SmsEndpointDirectory.findByEndpointId` resolves the provisioned number.
   No endpoint means no company, and the callback is refused (`unknown_endpoint`, 404). The
   company is never taken from the sender's number or from a claim in the payload.
2. **Authenticate.** `authenticateSmsCallback` checks header presence, signature version,
   timestamp skew, the HMAC of the exact raw body (constant time) and then the nonce. The
   nonce is consumed only after the signature verifies, so an unauthenticated caller cannot
   burn a nonce and make the provider's real delivery look replayed.
3. **Parse.** `SmsProviderAdapter.parseDelivery` returns a message, a delivery receipt or
   `unsupported`.
4. **Normalise.** `normalizeSmsInbound` builds assignment A's `inbound-message` with
   `channel: "sms"`, `authenticated: true`, the provider delivery id, and the consent
   document a consent keyword implies. It never sets `caseId` or `senderActorId`: a phone
   number is contact evidence, not identity, so the case link is established downstream.
5. **Deduplicate.** `SmsDeliveryLedger.record` writes through A's
   `InboundDeliveryRepository` inside one company-scoped transaction. A repeat returns
   `duplicate` with the first receipt time, calls nothing downstream and sends nothing.
6. **Respond.** `SmsConversationPort.respond` gets the accepted turn and returns a reply
   instruction, a handoff or no reply. It runs exactly once per accepted delivery.
7. **Assess and send.** `assessOutboundReply` applies the identity and consent rules, then
   the provider plans the send and the transport performs it. The outbound message is built
   through A's `outbound-message` contract, so a confirmation without a backend reference
   throws instead of reaching a customer.

A send whose outcome is indeterminate produces `reply_unknown` and an outbound message with
`status: "queued"` — never `sent` and never `failed`.

## Authority and consent rules

- **A phone number is never authority.** A reply whose `resolutionClaim` is
  `answer_from_record`, `action_confirmed` or `pending_update` needs an established identity
  (`challenge_verified`, `operator_sso` or `service_attested`) *and* the `verificationId`
  that authorised it. `contact_evidence` is refused with `identity_insufficient`.
  `isEstablishedAssurance` mirrors A's `isIdentityEstablished`; `test/reply.test.ts` asserts
  the two agree for every level.
- **Replying where the customer wrote needs no new consent.** `transactional_reply` to the
  address that sent the message is allowed on a `customer_initiated` basis.
- **Anything else needs recorded consent.** `sms_confirmation`, `channel_switch` and
  `marketing` require `consent.status: "granted"` with both `capturedAt` and `consentId`.
  A granted flag without a capture time and id is not enough.
- **Withheld consent stops everything**, including a plain reply: `STOP` (and the other
  keywords in `consent.ts`) produces `consent_withheld` and nothing is sent.
- **A plain reply cannot be redirected.** Sending `transactional_reply` text to a different
  number is refused (`recipient_outside_conversation`); use a purpose with consent instead.
- **A reply to our own number is refused** (`recipient_is_endpoint`), because the provider
  would deliver it straight back as a new inbound message.

## Ports the composition root supplies (J)

Every port is an interface in `ports.ts`. The package imports no SDK, no database and no
Node built-in, so all of these are injected.

| Port | Method | Semantics |
|---|---|---|
| `SmsEndpointDirectory` | `findByEndpointId(endpointId)` | Provisioned endpoint for a callback, or `null`. Selects the company. Endpoint selection is by route parameter, never by sender. |
| `SmsSigningSecretResolver` | `resolve(secretId)` | Secret value for an endpoint's `secretId`, or `null`. `null` refuses the callback (`unknown_secret`) — there is no fallback that accepts it. |
| `SmsHmac` | `computeHex({ secret, message })` | HMAC-SHA256 over UTF-8, lowercase hex. `apps/api` wires `node:crypto`; a Python or Rust front end can sign for the same endpoints. |
| `SmsReplayGuard` | `use({ providerId, secretId, nonce, issuedAt })` | `first_use` or `replayed`. Must cover the signature skew window (300s for the fixture scheme). |
| `SmsDeliveryLedger` | `record(input)` | `accepted` or `duplicate` (with the first receipt time). `createRepositoryDeliveryLedger` implements it over A's `TransactionalRepository`; the delivery record and the case event should share that transaction. |
| `SmsConversationPort` | `respond(turn)` | Everything downstream of an accepted message: case lookup or creation, identity, AI proposal, policy and execution, then the reply text. Called once per accepted delivery, never for a duplicate. Must not send an SMS itself. |
| `SmsConversationPort` | `recordOutbound?(turn, record)` | Optional. Records the sent, failed or queued reply on the case (`message_sent`). |
| `SmsConversationPort` | `recordReceipt?(notice)` | Optional. Applies a delivery receipt to a queued outbound message. |
| `SmsOutboundTransport` | `send(request, endpoint)` | The only network port. Returns the provider's raw response; the adapter interprets it. |
| `SmsClock` | `now()` | RFC 3339 with offset. Used for receipt time, skew and message timestamps. |
| `SmsIdGenerator` | `messageId()` | UUID for each normalised inbound message and each outbound reply. |

`SmsChannelWorkflow` (`new SmsChannelWorkflow(options)` → `handleCallback(envelope)`) takes
all of them plus an `SmsProviderAdapter`; `toSmsCallbackAck(result)` maps a result to an HTTP
status and body.

### HTTP surface

`POST /channels/sms/callbacks/:endpointId` (`apps/api/src/channels/sms`). Acknowledgements:
`200` accepted, duplicate or receipt (a duplicate must be acknowledged or the retry becomes
the duplicate); `400` unreadable body or missing raw body; `401` authentication failure;
`404` unknown endpoint. Nothing returns `5xx` by design, so a provider never re-delivers a
message that was already recorded.

## Contracts consumed from `@teekirol/shared-types`

`inboundMessageSchema`, `outboundMessageSchema`, `deliveryKey`, `AuthenticatedActor`,
`Consent`, `ResolutionClaim`, `HandoffReason`, and the repository interfaces
`InboundDeliveryRepository`, `TransactionalRepository`, `TransactionScope`,
`RecordInboundDeliveryInput` and `DeliveryOutcome`. Nothing is redefined here: the channel
adds provider-neutral SMS vocabulary around those documents, and every message it emits is
parsed through A's schemas.

Assignment A's fixtures are used as evidence rather than copied:
`test/normalize.test.ts` loads `fixtures/v1/valid/inbound-message-batch.unique-deliveries.json`
and asserts the adapter produces the same SMS fields the published example pins, while
deliberately omitting `caseId` and `senderActorId` because identity has not been established.

## Fixture transport

`createFixtureSmsProvider()` defines a documented wire format, `createFixtureSmsChannel()`
wires the workflow with fixture ports, and `createFixtureSmsTransport()` records sends and
answers from a queue (`'throw'` for a network fault).

```json
{ "type": "sms.message", "message": { "id": "sms-2026-03-04-8891", "from": "+61412345678",
  "to": "+61370000000", "text": "Thanks, the new time works.", "sentAt": "2026-03-04T02:21:00.000Z" } }
{ "type": "sms.receipt", "receipt": { "messageId": "sms-out-fixture-1", "status": "delivered", "at": "…" } }
```

Callbacks are signed as `v1=hmac-sha256(secret, "${timestamp}.${nonce}.${rawBody}")` with
`x-sms-signature`, `x-sms-timestamp`, `x-sms-nonce` and `x-sms-signature-version` headers.

## Verification

From the repository root, after `pnpm install`:

```sh
pnpm --filter @teekirol/shared-types build
npx tsc -p packages/integrations/tsconfig.json          # builds the package and its tests
npx tsc -p apps/api/tsconfig.json
node --test packages/integrations/dist/channels/sms/test/   # 59 tests, all passing
node --test apps/api/dist/channels/sms/test/                # 11 tests, all passing
```

Local verification needed the workspace link that J owns:

```sh
mkdir -p packages/integrations/node_modules/@teekirol apps/api/node_modules/@teekirol
ln -s ../../../shared-types packages/integrations/node_modules/@teekirol/shared-types
ln -s ../../../../packages/shared-types apps/api/node_modules/@teekirol/shared-types
ln -s ../../../../packages/integrations apps/api/node_modules/@teekirol/integrations
```

`node_modules` is ignored, so this leaves no tracked change. See "Wiring for J" below for the
manifest entries that replace it.

What the tests cover: normalisation against A's fixture; consent keywords and the consent
gate; identity gating per assurance level (with parity against A's helper); segment maths;
signature rules including skew, version, tampering and replay ordering; duplicate delivery
on a provider retry; a duplicate of a delivery that produced no reply; malformed, unsupported
and unknown-endpoint callbacks; receipts; transport faults; provider rejection versus
provider failure; the repository ledger's uniqueness and company boundary including two
concurrent deliveries; and an end-to-end HTTP round trip through a real Nest application with
`rawBody: true`, signed with `node:crypto` HMAC pinned to RFC 4231 vectors.

## Wiring for J

1. **Manifests.** Add `@teekirol/shared-types: "workspace:*"` to `packages/integrations`,
   and both `@teekirol/shared-types` and `@teekirol/integrations` to `apps/api`. The deep
   import `@teekirol/integrations/dist/channels/sms/index.js` is used because the package's
   root barrel is shared wiring; a `./channels/sms` export in `packages/integrations`
   `package.json` would let it be a clean subpath import.
2. **Route registration.** `createSmsChannelModule({ workflow, clock })` returns an
   unregistered dynamic module. Register it in `AppModule`.
3. **Raw body.** `NestFactory.create(AppModule, { rawBody: true })`. Nest captures the raw
   body for the JSON and urlencoded parsers only; a provider posting another media type
   needs its own raw body parser, otherwise callbacks are refused with `missing_raw_body`
   rather than verified against a re-serialised body.
4. **Configuration.** `defineSmsChannelConfig` validates endpoints and secrets at start-up;
   `createConfiguredEndpointDirectory` and `createConfiguredSecrets` serve them. No
   credential is stored in the repository.
5. **Replay guard.** `createInMemoryReplayGuard` is per process. Before running more than one
   API replica, implement the same `SmsReplayGuard` port over a shared store.
6. **Durable opt-out.** A `STOP` is reported on the normalised message
   (`consent.status: "withheld"`). The conversation layer must persist that suppression and
   apply it to sends from every channel; the adapter only enforces it for the current turn.
7. **Case event and delivery record.** Both should be written in the transaction that
   `SmsDeliveryLedger.record` opens, so an accepted delivery and its case event cannot
   diverge.

## Limits and caveats

- No live provider, credential or provisioned number is used. Fixture results are contract
  evidence only; the launch gate still needs a real inbound SMS and a real reply on the
  provisioned Australian number, plus its own provider adapter and authentication scheme.
- Segmentation is a good-faith GSM 03.38 / UCS-2 model, not a per-operator bill. Real
  providers differ on multi-part concatenation and on sender-id rules; the adapter owns the
  final segment count it reports.
- Delivery receipts are recognised and forwarded, but nothing enforces that a `failed`
  receipt for a `queued` reply is resolved; that reconciliation belongs with the execution
  work in E.
- The body length limit is the contract's 8000 characters. Real SMS is far shorter, so the
  practical limit is `SMS_MAX_SEGMENTS` on the reply path.
- `test/support/node-ambient.d.ts` declares the Node built-ins the tests use, because
  `packages/integrations` declares no `devDependencies`. If another channel package adds its
  own ambient declarations for the same modules, keep the shapes identical so they merge.

## Not owned here

Provider selection, credentials, number provisioning, verification rules, approval
thresholds and human support coverage are pilot-owner decisions. Case persistence, identity,
policy, execution and operator handoff are assignments B–F and I; this directory consumes
their contracts and supplies one channel.
