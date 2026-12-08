# Email channel adapter (assignment H · email)

Authenticated inbound email callbacks become the shared `InboundMessage` contract, and the
shared `OutboundMessage` contract becomes one provider-ready email. No inbound email provider
is selected for the pilot, so the provider, the mailbox registry and the callback signature
scheme sit behind ports with fixtures behind them.

This document is the wiring guide for the integration owner (J). It lists what to compose,
what each method guarantees, and what is still missing before launch.

## Where the code lives

| Path | Responsibility |
|---|---|
| `packages/integrations/src/channels/email/ports.ts` | Ports and result types. The only thing the API layer and J need to read. |
| `packages/integrations/src/channels/email/adapter.ts` | `EmailChannelAdapter`: inbound authentication, normalisation, deduplication; outbound guard, threading, send. |
| `packages/integrations/src/channels/email/authenticator.ts` | `HmacCallbackAuthenticator`: fixture signature scheme (HMAC-SHA256 over `<timestamp>.<raw body>`, replay window). |
| `packages/integrations/src/channels/email/inbound.ts` | Envelope validation and `InboundMessage` normalisation. |
| `packages/integrations/src/channels/email/headers.ts` | Header reading, Message-ID rules, subject sanitising. |
| `packages/integrations/src/channels/email/identifiers.ts` | Deterministic delivery and message ids (stable across provider retries). |
| `packages/integrations/src/channels/email/threading.ts` | Reply threading resolution and the in-memory thread store. |
| `packages/integrations/src/channels/email/outbound.ts` | Origin-channel/consent guard and provider dispatch building. |
| `packages/integrations/src/channels/email/fakes.ts`, `fixtures.ts` | Fixture provider, recording delivery port, in-memory delivery repository, sample data. |
| `apps/api/src/channels/email/` | `POST /channels/email/callback` route, raw-body handling, Nest module. |

## What J composes

```
provider callback ──> EmailCallbackController.receive
                        └─> EmailChannelAdapter.receive        (port: EmailInboundHandler)
                              ├─ EmailCallbackAuthenticator.authenticate
                              ├─ EmailProviderPort.parseCallback
                              ├─ EmailMailboxRegistry.resolveMailbox        → companyId
                              ├─ InboundDeliveryRepository.recordDelivery   (A's contract; B implements)
                              └─ InboundMessage                             → case/identity/AI layer
```

```
AI reply (OutboundMessage) ──> EmailChannelAdapter.send
                                ├─ outboundMessageSchema validation (shared contracts)
                                ├─ origin-channel/consent guard
                                ├─ EmailThreadStore.findSentMessage           (idempotency + threading parent)
                                ├─ EmailDeliveryPort.send
                                └─ EmailThreadStore.recordSentMessage
```

### Wiring checklist

1. Package dependencies (J owns manifests and the lockfile):
   - `packages/integrations`: add `"@teekirol/shared-types": "workspace:*"`.
   - `apps/api`: add `"@teekirol/shared-types": "workspace:*"` and `"@teekirol/integrations": "workspace:*"`.
   Turbo then orders `build` correctly; today both packages resolve those names only because of
   local links.
2. Barrel export (J owns shared package exports): add to `packages/integrations/src/index.ts`:
   ```ts
   export * from './channels/email/index.js';
   ```
   Sibling channel agents add their own line; do not merge them by hand into one edit per agent.
3. Route registration: import `EmailChannelModule.forRoot({ handler })` into `AppModule`,
   where `handler` is the configured `EmailChannelAdapter`.
4. Raw body: create the app with `NestFactory.create(AppModule, { rawBody: true })`. Without the
   captured bytes the route answers `400 raw_body_unavailable` instead of verifying a signature
   against a re-serialised body.
5. Configuration (pilot-owner decisions, not hard-coded here): provider id, callback secret,
   timestamp/signature header names, replay window, mailbox-to-company map, sending mailbox per
   company, default subject.
6. Test wiring: `packages/integrations` and `apps/api` have no `test` script yet. Once J adds one,
   `node --test dist/channels/email/` (integrations) and `node --test dist/channels/email/`
   (api) run the suites committed here.

## Method reference

### `EmailChannelAdapter.receive(request: EmailCallbackRequest): Promise<EmailInboundResult>`

Order of work, and what each step guarantees:

1. Callback body larger than `maxBodyBytes` (default 256 KiB) → `invalid / oversized_body`,
   before any crypto.
2. `EmailCallbackAuthenticator.authenticate(request, now)` → `unauthenticated` with
   `signature_missing | signature_mismatch | timestamp_missing | timestamp_invalid | timestamp_stale`.
   Nothing is parsed into a message until the callback is authenticated.
3. `EmailProviderPort.parseCallback` → `invalid / malformed_body | missing_field`.
4. Envelope checks → `invalid / provider_mismatch | unsafe_header | address_not_email |
   field_out_of_range | missing_field`.
5. `EmailMailboxRegistry.resolveMailbox(recipient)` → `invalid / unknown_mailbox`. The receiving
   mailbox is the only source of `companyId`.
6. Deterministic ids: `deliveryId` and `messageId` are a pure function of the provider message
   identity, so a retry produces the same ids.
7. `InboundDeliveryRepository.recordDelivery` → `duplicate` when the delivery was claimed before.
   The result carries the original `messageId`, the `deliveryKey` and `firstReceivedAt`.
8. Accepted: `{ message: InboundMessage, mailboxId, threading, truncated }`.

Guarantees and deliberate omissions:

- `message.caseId` and `message.senderActorId` are never set. An email address is not proof of
  identity; the case layer links the channel after verification (`CaseRepository.linkChannel`).
- `message.consent` is the structured consent the provider port received, or
  `{ status: 'not_requested' }`. Consent is never inferred from prose.
- `threading` is evidence (`inReplyTo`, `references`, rejected values). It is not a case link.
- `truncated` is true when the body exceeded the 8000-character contract limit and was cut.

Call this inside the same transaction or outbox step that writes intake. The delivery record is a
claim: a callback that is claimed but never turned into a case event is lost to a retry, which is
why A's `TransactionalRepository` exists.

### `EmailChannelAdapter.send(command: EmailOutboundCommand): Promise<EmailOutboundResult>`

| Field of `command` | Meaning |
|---|---|
| `message` | Shared `OutboundMessage`. Validated with `outboundMessageSchema`; verification secrets are refused. |
| `caseOriginChannel` | The channel the customer first used, from the case record. |
| `consent` | Recorded consent to use a channel other than the origin. |
| `from` | The company mailbox the reply is sent from; must belong to `message.companyId`. |
| `subject` | Optional. A reply defaults to `Re: <parent subject>`, a new thread to the adapter default. |

Results:

| Result | Meaning | Caller action |
|---|---|---|
| `sent` | Provider accepted the message; the thread record was written. | Update the outbound message status and reply. |
| `duplicate` | This outbound `messageId` was already sent; the provider was not called. | Report the original send. |
| `blocked` | `invalid_message`, `not_email_channel`, `company_mismatch`, `consent_required`. Nothing was sent. | Fix the composition or ask the customer for consent, then retry. |
| `rejected` | Provider refused it. Nothing is recorded as sent. | Record the failure; do not retry without a reason. |
| `unknown` | Provider may have accepted it (timeout, transport, unparsable response). | Reconcile by outbound `messageId` before retrying; a retry reuses the same id, so the provider can deduplicate. |

Rules enforced:

- A reply goes to the channel the customer used. Sending email for a conversation that started on
  another channel requires `consent.status === 'granted'`; otherwise the send is blocked and
  reported, not attempted.
- Threading follows only a message this adapter recorded for the same company and case. An
  unresolvable reference starts a new thread and is reported as `ignoredReference`.
- Header values are sanitised, so a subject cannot inject a header. Reply prefixes are collapsed
  and the subject is capped at 180 characters.
- The outbound `messageId` is the idempotency key: the provider sees the same key on every retry.

### Ports to implement for a real provider

| Port | Production implementation |
|---|---|
| `EmailCallbackAuthenticator` | The selected provider's scheme. `HmacCallbackAuthenticator` is a fixture; if the provider signs differently, implement the port or configure the header names it uses. |
| `EmailProviderPort` | Provider payload → `EmailInboundEnvelope`. Must extract plain text (an HTML-only message becomes `missing_field`). |
| `EmailMailboxRegistry` | Company-scoped inbound mailbox lookup, from configuration or the database. |
| `InboundDeliveryRepository` | B's database implementation, unique on `(companyId, channel, address, deliveryId)`. |
| `EmailThreadStore` | Table keyed by `(companyId, caseId, messageId)`; also the outbound idempotency record. |
| `EmailDeliveryPort` | Provider send API. Must honour the idempotency key and distinguish rejection from an unknown outcome. |

Fakes for tests and local composition: `FixtureEmailProvider`, `RecordingEmailDeliveryPort`,
`InMemoryDeliveryRepository`, `StaticMailboxRegistry`, `InMemoryEmailThreadStore`,
`createFixtureAdapter()`.

## Route contract

`POST /channels/email/callback` — `EmailCallbackController.receive`

| Case | Status | Body |
|---|---|---|
| Accepted | 202 | `{ status: 'accepted', messageId, deliveryKey }` |
| Duplicate delivery | 202 | `{ status: 'duplicate', messageId, deliveryKey }` (acknowledged so the provider stops retrying) |
| Not authenticated | 401 | `{ code: 'signature_missing' \| ..., detail }` |
| Authenticated but unusable | 400 | `{ code: 'unknown_mailbox' \| 'malformed_body' \| ..., detail }` |
| Raw body or headers missing | 400 | `{ code: 'raw_body_unavailable' \| 'headers_unavailable', detail }` |
| Handler failure | 500 | `{ code: 'handler_failed', detail }` |

## Verification

Before J declares the workspace dependencies, resolve them with gitignored links and add the one
temporary barrel export:

```bash
ROOT=$PWD
mkdir -p packages/integrations/node_modules/@teekirol apps/api/node_modules/@teekirol
ln -sfn "$ROOT/packages/shared-types" packages/integrations/node_modules/@teekirol/shared-types
ln -sfn "$ROOT/packages/shared-types" apps/api/node_modules/@teekirol/shared-types
ln -sfn "$ROOT/packages/integrations" apps/api/node_modules/@teekirol/integrations
printf "export * from './channels/email/index.js';\n" >> packages/integrations/src/index.ts   # temporary
```

Then:

```
pnpm --filter @teekirol/shared-types build
pnpm --filter @teekirol/integrations build
pnpm --filter @teekirol/api build
node --test packages/integrations/dist/channels/email/
node --test apps/api/dist/channels/email/
```

Restore the barrel export (`git checkout packages/integrations/src/index.ts`) before committing;
the link directories are gitignored.

Covered by the committed suites (47 tests in total):

- inbound: normalisation of every contract field, second-company mailbox, reply-header evidence,
  body truncation, oversize refusal;
- authentication: missing, tampered and stale signatures, missing timestamp, provider mismatch,
  header-injection attempt in the message id;
- invalid callbacks: malformed JSON, missing field, non-email sender, unknown mailbox;
- duplicate delivery: same message twice, provider retry counter, distinct messages, stable ids,
  company-scoped delivery keys;
- outbound: origin-channel send, channel change with withheld/unrequested/granted consent, wrong
  channel, company mismatch, invalid contract message, invalid destination, provider rejection,
  unknown outcome then retry, repeated send;
- threading: new thread, reply under the recorded message, references from another case or
  company ignored, subject injection, non-Message-ID provider ids, prefix collapsing;
- route: 202 accepted, 202 duplicate, 401, 400, 400 for a missing raw body, 500 handler failure,
  byte-body decoding, end-to-end with the real adapter behind the controller.

## Open items before launch

- Provider selection and its signature scheme; the fixture authenticator is not provider-backed
  evidence.
- Real inbound mailbox routing and the sending domain/SPF/DKIM configuration.
- Consent capture for email-to-other-channel replies: the AI service must return a structured
  consent record; this adapter only stores and enforces it.
- `@types/node` is not a dependency of `packages/integrations`, so
  `src/channels/email/test-support/node-ambient.d.ts` declares the two Node modules the tests use.
  Delete it when J adds `@types/node` to that package.
- Bounce and complaint callbacks (delivery status for outbound mail) are not handled here; they
  need the outbound `messageId` to map back to a case, and belong with the provider's notification
  scheme once a provider is chosen.
