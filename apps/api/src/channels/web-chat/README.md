# Web chat channel — integration notes

The customer chat feature is one channel, implemented end to end, with every dependency that
belongs to another part of the system injected rather than imported. This note is what the API
shell, the package manifests and the remaining services need to supply.

## What is here

| Path | Owns |
| --- | --- |
| `packages/integrations/src/channels/web-chat` | The channel itself: sessions, inbound normalisation and deduplication, outbound replies, the customer view, the HTTP payloads, and in-memory adapters for a local run and for tests |
| `apps/api/src/channels/web-chat` | The Nest controller that serves those payloads, the port tokens, the module, and a scripted development gateway |
| `apps/web/app/routes/concierge.chat.tsx` | The Remix customer screen |
| `apps/web/app/lib/web-chat` | The Remix loader and action, the session cookie, the HTTP client, wording, and route-scoped styles |

## Registering the API module

`apps/api/src/main.ts` does not register the channel yet. Add it to the application module:

```ts
import { WebChatModule } from './channels/web-chat/index.js';

@Module({ imports: [WebChatModule.forRoot()] })
class AppModule {}
```

With no arguments the module wires the in-memory session store, the in-memory delivery
repository, a recording reply transport and the scripted development gateway, so the routes run
against a local API before the owning services exist. Pass `WebChatModuleOptions` to replace them.

## Ports the channel needs

Each token is defined in `ports.ts`. Nothing in the channel imports another app.

| Token | Interface | Supplied by |
| --- | --- | --- |
| `WEB_CHAT_SESSION_STORE` | `ChatSessionStore` | Durable session storage |
| `WEB_CHAT_DELIVERY_REPOSITORY` | `InboundDeliveryRepository` | Delivery deduplication; unique on company, channel, address and delivery id |
| `WEB_CHAT_TRANSPORT` | `OutboundChatTransport` | Outbound reply delivery (for web chat this records the reply for the transcript) |
| `WEB_CHAT_OUTBOUND_LEDGER` | `OutboundReplyLedger` | Stops the same reply being sent twice after a retry |
| `WEB_CHAT_GATEWAY` | `ChatCaseGateway` | Case, identity, policy, execution and AI work: `load`, `accept`, `verify`, `confirm`, optional `transcript` |
| `WEB_CHAT_CLOCK` | `ChatClock` | Server clock; injected so tests move time |
| `WEB_CHAT_COMPANY_ID` | `string` | The tenant a single-tenant deployment serves |

`DevelopmentChatGateway` stands in for the case gateway. It builds real contract documents, but
its booking reference is synthetic and it must be replaced before anything ships. Its
`devScenario` switch (`confirmed`, `pending`, `slot_lost`, `unknown_outcome`) and
`devVerificationCode` (default `123456`) exist to exercise the customer states.

## HTTP contract

Endpoints are fixed in `webChatEndpoints` (`packages/integrations/src/channels/web-chat/http.ts`);
requests and responses are the Zod schemas in the same file, parsed on both sides.

| Method | Path | Response | Notes |
| --- | --- | --- | --- |
| `POST` | `/channels/web-chat/sessions` | `201 ChatSessionResponse` | Optional `{ companyId }`; otherwise the configured company |
| `GET` | `/channels/web-chat/conversation` | `200 ChatSessionResponse` | Session, customer view, locked case, transcript |
| `POST` | `/channels/web-chat/messages` | `202 SendMessageResponse` | Deduplicated on `clientMessageId` |
| `POST` | `/channels/web-chat/verification` | `200 VerificationResponse` | Scoped to one case action; the code is never stored or echoed |
| `POST` | `/channels/web-chat/confirmation` | `200 ConfirmationResponse` | Bound to `parametersDigest`, so changed details invalidate it |

The session id travels in the `x-teekirol-chat-session` header (`CHAT_SESSION_HEADER`). Errors are
`{ code, detail, issues? }`: `401 unknown_session` when the session is unknown or expired,
`400 invalid_request` for a body that fails its schema or a rejected submission.

## Web app side

The Remix route never calls the API from the browser and no CORS is needed. `app/lib/web-chat/client.server.ts`
builds the HTTP client from `CONCIERGE_API_URL`, falling back to `API_URL` and then
`http://localhost:3001`; a `webChatApi` on the Remix load context replaces it, which is how the
route tests run without a server. `getLoadContext` in `apps/web/vite.config.ts` is where that
injection belongs if a deployment wants it.

The browser conversation is the `teekirol_chat` cookie: `HttpOnly`, `SameSite=Lax`, `Secure` on a
TLS request, renewed on every load. It names a conversation, never a customer.

`apps/web/vite.config.ts` sets `ssr.external: ['@teekirol/integrations']`. Without it the Remix
build fails: the package is CommonJS, so Rollup cannot see its re-exported names while bundling
the server build.

## Package manifests

These are still needed and are not in this commit:

- `packages/integrations/src/index.ts` should re-export the channel so the API and the route have
  one dependency for the documents they render:
  `export * from './channels/web-chat/index.js';`
- `packages/integrations/package.json` needs `@teekirol/shared-types` and `zod` in `dependencies`.
- `apps/api/package.json` and `apps/web/package.json` need `@teekirol/integrations` (and the API
  `@teekirol/shared-types`) in `dependencies`.
- `pnpm-lock.yaml` needs the matching install.

## Running the tests

There is no test runner package. Each suite is TypeScript compiled by its own `test/tsconfig.json`
and executed by `node` with the built-in test runner:

```sh
# packages/integrations
../../node_modules/.bin/tsc -p test/tsconfig.json
node node_modules/.verify/test/channels/web-chat/<name>.test.js

# apps/api
../../node_modules/.bin/tsc -p test/tsconfig.json
node node_modules/.verify/test/channels/web-chat/web-chat.http.test.js

# apps/web
../../node_modules/.bin/tsc -p test/tsconfig.json
node node_modules/.verify-web/test/web-chat/route.test.js
```

The compiled output sits under `node_modules`, so `node --test` refuses to collect it; run each
compiled file directly instead. `packages/integrations/dist` must be built first because the API
and the web app import the package entrypoint.
