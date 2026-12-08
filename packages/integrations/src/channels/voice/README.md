# Australian voice channel

Inbound calls to a provisioned Australian local number, normalised into the shared
concierge contracts, with persisted call state, speech ports and explicit SMS consent.

This directory is transport and channel state only. It authenticates provider callbacks,
deduplicates deliveries, records what happened on the call, and speaks replies back on
the same call. It does **not** establish caller identity, link a case, evaluate policy or
write to a company backend; those belong to C, D and E.

Owned files: this directory in `packages/integrations` and
`apps/api/src/channels/voice`. Common manifests, the package barrel and the lockfile are
owned by J — see [Requirements for J](#requirements-for-j).

## The shape of a call

```text
provider POST ─► codec.parse ─► authorise(number, signature, freshness)
                              ─► recordDelivery (dedupe)     ← nothing is written before this
                              ─► speech-to-text (audio only)
                              ─► redact verification responses
                              ─► sessions.applyEvent (lifecycle, transcript, disconnect)
                              ─► InboundMessage (channel: voice, audio_transcript)
```

A reply travels the other way: `sendReply(outbound, callId)` reads the persisted session,
refuses a call that has ended, synthesises speech and plays it into the call.

## Adapter methods

`new VoiceChannelAdapter(dependencies)` — the whole surface the composition root needs.

| Method | Semantics | Returns |
|---|---|---|
| `acceptCallback(request)` | Parse (untrusted) → resolve the dialled number → verify the provider signature, key id, credential validity and timestamp freshness → reject on any mismatch → `recordDelivery` → apply the lifecycle event → build the normalised message. Writes nothing for a rejected callback. | `VoiceCallbackOutcome` (below) |
| `sendReply(outbound, callId)` | Loads the session by `outbound.companyId` + `callId`. Throws `VoiceChannelScopeError` for another company, another channel or another caller number. Returns `call_ended` without synthesising anything when the session is terminal. | `VoiceReplyReceipt` |
| `captureSmsConsent(input)` | Validates and persists the consent captured during the call. Throws `VoiceConsentError` for a grant without explicit verbal evidence, without a consent id or without an agreed destination. Idempotent on `consentId`. | `VoiceSessionTransition` |
| `authoriseSmsConfirmation({ companyId, callId })` | Answers whether an SMS confirmation may be sent and to which number. The destination comes from the consent record, never from caller ID. | `SmsConfirmationAuthorization` |
| `resolveReconnect({ companyId, callerNumber })` | Describes the most recent call from that number: state, disconnect time, whether a case is linked. **Never returns the case id**; `requiresVerification` is always `true`. | `VoiceReconnectResult` |
| `getCallSession(companyId, callId)` | The persisted call record, for handoff context and support. | `VoiceCallSession \| null` |

`acceptCallback` outcomes:

| Outcome | Meaning | Suggested reply to the provider |
|---|---|---|
| `message_accepted` | Normalised message for the case pipeline; includes `withheldSpans`, `truncated` and `onlyWithheldSpans`. | 202 |
| `lifecycle_recorded` | `call_answered`, `call_disconnected` or `call_failed` applied to the session. | 200 |
| `duplicate` | This delivery id was already accepted. No message, no reply, no state change. | 200 |
| `ignored` | `out_of_order` or `stale_after_disconnect`. The persisted record already decided. | 200 |
| `transcription_failed` | Audio accepted but nothing was heard. Ask the caller to repeat; do not invent text. | 200 |
| `invalid_event` | Authenticated but unusable (unparsable body, non-E.164 caller, empty transcript, unevidenced consent). | 422 |
| `rejected` | Not provably from the provider, for the reason in `reason`. | 401, with no reason in the body |

`sendReply` receipts: `spoken` (carries the audio, the spoken time and the
`resolutionClaim.kind`), `call_ended`, `unknown_call`, `synthesis_failed`,
`speak_failed`. Only `spoken` means the customer heard it.

## Ports

| Port | Responsibility | What a production implementation must guarantee |
|---|---|---|
| `ProvisionedVoiceNumberDirectory` | Dialled number → owning company, number id and its credentials. | One lookup per number, no cross-company fallback, no "any number" wildcard. |
| `VoiceProviderCodec` | Provider body → `VoiceProviderEvent`. | Validate shape only. It never decides trust, and it never reads a credential. |
| `CallbackSignatureVerifier` | HMAC-SHA256 over `<timestamp>\n<rawBody>` with a constant-time compare (`HmacSha256SignatureVerifier` is the default). | Timing-safe, no logging of the secret or the expected digest. |
| `InboundDeliveryRepository` | Shared contract from `@teekirol/shared-types`. | Unique on company, channel, address and delivery id; a repeat returns `duplicate`. |
| `VoiceCallSessionRepository` | Call state, transcript, consent, disconnect, verified case link. | Atomic, idempotent on `(companyId, callId, eventId)`, monotonic on sequence, terminal on disconnect (`applyVoiceSessionEvent` is the reference). |
| `SpeechToTextPort` | Recording → transcript for `en-AU`. | Returns `failed`/`unavailable` rather than guessed text. |
| `SpeechOutputPort` | Reply text → audio for `en-AU`. | Keyed by company and call; the text is the source of truth. |
| `VoiceGatewayPort` | Plays audio into the live call. | Reports `call_ended` when the caller has gone. |

`Fixtures.ts` provides in-memory implementations of every port, a signed fixture
transport (`FixtureVoiceTransport`, provider name `au-voice`) and
`createFixtureVoiceChannel()` which wires them together with a fixed clock and a
deterministic UUID generator. They are fixtures, not provider sandbox evidence.

## Authorisation

The callback is authorised for one provisioned number, by that number's credential. There
is no operator session, no shared global secret and no cookie anywhere in the path, which
is what makes inbound calls operator-independent.

- Authorisation proves the provider sent the body for that number. It does not prove who
  the caller is: caller ID stays `contact_evidence`, and `InboundMessage` is emitted with
  no `caseId` and no `senderActorId`.
- The dialled number selects the company. A body that names another company is rejected
  with `company_mismatch`, and every repository call is keyed by that company.
- Freshness defaults to 300 seconds (`maxClockSkewSeconds`); the timestamp is part of the
  signed payload, so an old body cannot be re-signed with a new timestamp.
- Rejections are logged with their reason and answered with an opaque 401, so an
  unauthenticated caller cannot probe which numbers exist.
- An operator taking the case later does not revoke transport authorisation: disconnect
  and consent callbacks still need to land while a human owns the case. Automated writes
  stay paused through E's dispatch guard, not here.

## Disconnect and recovery

- A disconnect is persisted as `state: 'disconnected'` (or `'completed'` when the
  conversation finished) plus `disconnect: { at, reason, lastSequence, lastEventId }`.
- After a terminal event no callback moves the call back to `active`; late speech is
  `ignored` and duplicates are acknowledged. Provider retries and reordered webhooks
  therefore cannot revive a finished call or record speech twice.
- The redacted transcript, the reported consent and the captured SMS consent survive the
  drop, so a confirmation owed to the customer can still be sent on a consented channel
  and the case keeps its last confirmed step (E/C own the step record).
- `resolveReconnect` tells the conversation that a previous call exists and that
  verification is required, without disclosing the case. `linkVerifiedCase` is the only
  way a case reaches the call record, and it is called by C after verification.

## SMS consent

Calling a company is not consent to be texted, and the number the customer dialled from is
not an agreed destination.

- `captureSmsConsent` requires `status: 'granted'` to carry
  `evidence: 'explicit_verbal_confirmation'`, a `consentId` and the agreed E.164 `to`.
- A provider-reported `consent` object on a callback is recorded as informational
  (`reportedConsent`) and never authorises a send.
- `authoriseSmsConfirmation` returns `allowed: false` with a reason
  (`consent_not_requested`, `consent_withheld`, `consent_evidence_missing`,
  `destination_missing`, `destination_invalid`, `no_call_session`) and the SMS channel
  must honour it.

## Verification secrets

Transcript spans marked `sensitivity: 'verification_response'` are replaced with
`[verification response withheld]` before they reach a message or the session record.
Defence in depth also withholds a span that names a verification artefact ("code",
"PIN", "one-time code", "password", "security answer") or is only a 4 to 8 digit run
(`redactDigitRuns`, on by default; turn it off only for a deployment whose customers
speak other bare numbers). `assertNoVerificationSecrets` runs again on the finished
`InboundMessage`.

## API layer

`apps/api/src/channels/voice` registers `POST /channels/voice/callback`:

| Outcome | Status | Body |
|---|---|---|
| `message_accepted` | 202 | `{ status: 'accepted', eventId, messageId, callState, withheldSpans, transcriptTruncated }` |
| `lifecycle_recorded` | 200 | `{ status: 'recorded', eventId, lifecycle, callState }` |
| `duplicate` | 200 | `{ status: 'duplicate', eventId }` |
| `ignored` | 200 | `{ status: 'ignored', eventId, reason, callState }` |
| `transcription_failed` | 200 | `{ status: 'speech_unavailable', eventId }` |
| `invalid_event` | 422 | `{ status: 'invalid_event', reason, detail }` |
| `rejected` | 401 | `{ status: 'unauthorized' }` — never the reason |
| no body, or an unexpected failure | 400 / 500 | `{ status: 'invalid_request' }` / `{ status: 'error' }` |

`VoiceChannelService` also exposes `sendReply`, `captureSmsConsent`,
`authoriseSmsConfirmation`, `resolveReconnect` and `getCallSession` for in-process use.
They are deliberately not routes: they answer with consent and customer destinations, so
exposing them needs the caller-authenticated API that C and J own.

## Requirements for J

1. **Manifests and lockfile** (J owns): add `"@teekirol/shared-types": "workspace:*"` to
   `packages/integrations`, and `"@teekirol/integrations": "workspace:*"` plus
   `"@teekirol/shared-types": "workspace:*"` to `apps/api`. Nothing outside these
   directories was edited here.
2. **Barrel export** (J owns): add one line to `packages/integrations/src/index.ts` —
   `export * from './channels/voice/index.js';`. The API layer imports
   `@teekirol/integrations`, not a deep `dist` path.
3. **Raw body**: create the Nest app with `{ rawBody: true }` so `req.rawBody` carries the
   signed bytes. Without it the service re-serialises the parsed body, logs
   `voice.callback_without_raw_body`, and the signature check will normally fail.
4. **Register the module**: `VoiceChannelModule.forRoot({ adapter })` in `AppModule`, with
   the adapter built from the ports above. Keep the existing `/health` route.
5. **Compose the dependencies** for one tenant or many: `ProvisionedVoiceNumberDirectory`
   backed by the provisioned-number table, `VoiceProviderCodec` for the chosen provider,
   `HmacSha256SignatureVerifier` (or the provider's own scheme), B's
   `InboundDeliveryRepository`, the database `VoiceCallSessionRepository`, the speech
   vendor ports and the telephony gateway.
6. **Dispatch accepted messages** to the case pipeline: `message_accepted.inbound` is a
   `@teekirol/shared-types` `InboundMessage`; hand it to C's delivery entry point, which
   owns identity, `caseId` and replies. Do not treat `withheldSpans > 0` as intent.
7. **Replies**: for an `OutboundMessage` addressed to `voice`, call
   `sendReply(message, callId)`; on `call_ended` consider the SMS confirmation path, but
   only when `authoriseSmsConfirmation` allows it, and send it through H-sms.
8. **Reconnect**: before asking a returning caller anything, call `resolveReconnect`; it
   carries no case data, and C's verification decides what may be disclosed next.
9. **Session repository**: implement the five methods with the reference semantics in
   `session.ts`. The disconnect rule is the one that matters most — a conditional update
   that refuses to move a terminal call, not a read followed by a write.
10. **Call ids and event ids**: the provider's event id is the delivery id, so it must be
    unique per caller; the fixture ids embed the call id (`voice-call-<id>-<seq>`). A
    provider that reuses event ids across calls needs its codec to prefix them.

## Verification

Fixture transport only — no line is provisioned, no provider account is used and no live
call is claimed.

The committed branch does not build `apps/api` on its own, because items 1 and 2 above
are J's: `@teekirol/integrations` is not yet a declared dependency and the package barrel
does not yet export this directory. That wiring was applied temporarily to run the full
workspace (`pnpm build`, `pnpm typecheck`: 7 builds, 9 typecheck tasks) and the two test
suites, then reverted, so the diff stays inside the two owned directories. Once J lands
items 1 and 2, run:

```sh
pnpm build && pnpm typecheck
pnpm exec tsc -p packages/integrations/src/channels/voice/tsconfig.test.json
node --test packages/integrations/src/channels/voice/dist/test/   # 34 tests
node --test apps/api/dist/channels/voice/test/                    # 9 tests
```

Before that wiring lands, the same checks need local links (`node_modules` is ignored):

```sh
mkdir -p packages/integrations/node_modules/@teekirol apps/api/node_modules/@teekirol
ln -sfn ../../../../packages/shared-types packages/integrations/node_modules/@teekirol/shared-types
ln -sfn ../../../../packages/integrations apps/api/node_modules/@teekirol/integrations
ln -sfn ../../../../packages/shared-types apps/api/node_modules/@teekirol/shared-types
printf "\nexport * from './channels/voice/index.js';\n" >> packages/integrations/src/index.ts
pnpm --filter @teekirol/shared-types build
```

What those tests establish:

- the normalised message equals the published
  `fixtures/v1/valid/inbound-message.voice-transcript.json` and passes
  `inboundMessageSchema` and `findVerificationSecrets`;
- a signed fixture callback is accepted, and a repeated delivery is accepted once;
- a missing, malformed, replayed, foreign-company, unknown-number, unknown-key and
  revoked-credential callback is rejected with nothing persisted;
- a disconnect is persisted, a repeated disconnect is a duplicate, late speech and
  reordered segments are ignored, and a reply after the drop is `call_ended` with no
  synthesis;
- a returning caller is offered a resume that carries no case id, before and after
  linking;
- SMS consent: explicit grant allowed, unevidenced grant refused, withheld respected,
  provider-reported consent not accepted as a grant, consent surviving a dropped call;
- spoken verification responses never reach the message or the call record;
- audio-only events use the speech-to-text port, and an unheard recording is reported
  instead of invented;
- the HTTP mapping: 202/200/200/422/401/400/500, opaque 401 bodies, and the module wiring.

What remains provider-backed for launch: an actual inbound call to the provisioned
Australian number, the real provider's callback signature scheme, real speech vendor
behaviour for `en-AU`, and telephony `call_ended` semantics under a dropped network.
