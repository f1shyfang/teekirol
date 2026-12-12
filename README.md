# <a href="https://github.com/f1shyfang/teekirol" aria-label="teekirol"><img src="apps/web/public/teekirol-mark.png" width="36" height="36" alt=""> teekirol</a>

**Build support conversations into your app.**

teekirol is a Remix, NestJS and FastAPI monorepo for customer support conversations. The Remix app documents the local Conversations API and its Node.js and Python SDK previews for integrating support into your own product.

[![Remix](https://img.shields.io/badge/Remix-2.17.5-000000?logo=remix&logoColor=white)](https://remix.run/docs)
[![NestJS](https://img.shields.io/badge/NestJS-11.2.12-e0234e?logo=nestjs&logoColor=white)](https://nestjs.com)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115.12-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169e1?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9.3-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)

## Demo & Visual Preview

<div align="center">
  <img src="docs/images/conversations-docs.png" alt="Teekirol Conversations developer docs showing the API reference and Node.js and Python quickstart links" width="880">
  <p><em>Conversations API reference and Node.js and Python SDK quickstarts.</em></p>
</div>

[View the developer docs locally](http://127.0.0.1:5173/docs/conversations) with a web-only start that needs no provider keys and no Conversations fixture. Go directly to the [API reference](http://127.0.0.1:5173/docs/conversations#reference) or the [SDK quickstart](http://127.0.0.1:5173/docs/conversations#install).

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@teekirol/web
pnpm --filter @teekirol/web exec remix vite:dev --host 127.0.0.1 --port 5173 --strictPort
```

Open http://127.0.0.1:5173/ for the home page. The Turbo build compiles the workspace dependencies first. Both pages render without the API or AI service.

The commands above start the docs in this checkout. The separate linked Conversations API preview checkout from [draft PR #9](https://github.com/f1shyfang/teekirol/pull/9) is required to exercise the SDK against a real loopback fixture. The SDK tarball and wheel are local preview artifacts supplied by a maintainer. The samples use a separately provisioned loopback Conversations API or a mocked transport. For concierge chat and the operator queue, use the full-stack setup and the fixture configuration described in the [local booking pilot](tests/acceptance/pilot/README.md).

## The Vision

- **Integrate through an API.** Eight preview operations cover starting a conversation, sending one message, verification and transcript reads, and the adviser handoff. The Conversations preview serves them under `/v1/conversations`.
- **Use a client in your stack.** Install the Node.js or Python preview in your backend. The quickstart shows each operation and the identifiers to retain for recovery.
- **Recover and hand off safely.** In the preview fixture, a `202` acknowledges durable message intake. Start recovery reuses the original idempotency key. Message and verification recovery use bodyless retries. Transcript reads and adviser requests require verified access and the appropriate permissions.

Keep the credential on your backend and derive a stable pseudonymous subject from the signed-in session.

## Architecture

```mermaid
flowchart LR
  browser["Browser"] --> remix["Remix UI<br/>apps/web"]
  remix --> docs["Developer docs<br/>/docs/conversations, static"]
  remix --> fixture["Fixture web chat and operator routes<br/>/concierge/chat, /operator/cases"]
  fixture --> fixtureApi["NestJS fixture API<br/>existing endpoints"]
  backend["Independent customer backend"] --> clients["Node.js or Python SDK<br/>or direct HTTP"]
  clients --> preview["NestJS Conversations API preview<br/>/v1"]
  fixtureApi --> data["Prisma and PostgreSQL"]
  fixtureApi --> workflow["Workflow engine and Guardrails"]
  fixtureApi --> assistant["FastAPI assistant and model fixture"]
  preview --> data
  preview --> workflow
  preview --> assistant
```

A browser opens the Remix UI. Developer docs render as static HTML. Fixture chat and the operator queue call the existing NestJS fixture endpoints. A customer backend calls the separate Conversations API preview through the Node.js SDK, the Python SDK or direct HTTP. The NestJS paths use Prisma and PostgreSQL for storage, the workflow engine and Guardrails for conversation logic, and the FastAPI assistant and model fixture for conversation turns.

## Requirements

- Node.js 22 or newer
- pnpm 10.12.1
- Docker and Docker Compose
- Python 3.12, only if running the AI service outside Docker

## Getting started

```sh
cp .env.example .env
pnpm install
docker compose up -d --wait
pnpm db:generate
pnpm db:migrate
pnpm dev
```

Compose starts PostgreSQL, Redis, and the AI service. `pnpm dev` starts the web app and API.

| Service | Local address |
| --- | --- |
| Web app | http://localhost:5173 |
| API health | http://localhost:3001/health |
| AI service health | http://localhost:8000/health |
| PostgreSQL | `localhost:5432` by default |
| Redis | `localhost:6379` |

PostgreSQL and Redis are bound to localhost. If port 5432 is in use, set `POSTGRES_PORT` in `.env` and change the port in `DATABASE_URL` to match before starting Compose. For example, use `POSTGRES_PORT=5433` and `localhost:5433` in the database URL. The example `.env` contains development credentials only.

The root `.env` is loaded by the database scripts. The API development task currently uses port 3001; the `PORT` value in `.env` is not loaded by `pnpm dev`.

To stop the containers without deleting the PostgreSQL volume, run `docker compose down`.

## Database

The Prisma schema and migrations live in `packages/db/prisma`. Run `pnpm db:migrate` after changing the schema to create and apply a development migration. Run `pnpm db:generate` to regenerate the client.

The initial schema stores workflow definitions, executions, and execution trace events. Each execution includes a snapshot of its workflow definition so later edits do not change the recorded definition. Deleting an execution deletes its traces; workflows with executions cannot be deleted until those executions are removed.

## Development commands

- `pnpm build` builds the TypeScript packages and apps.
- `pnpm typecheck` checks TypeScript across the workspace.
- `pnpm test` runs every package test task, then the acceptance suite in `tests/acceptance`.
- `pnpm test:acceptance` runs only the acceptance suite, with no database, credentials, or network.
- `pnpm test:pilot` runs the [local concierge booking rehearsal](tests/acceptance/pilot/README.md) through web chat, the API, FastAPI, PostgreSQL, and the booking fixture.
- `pnpm verify` runs build, typecheck, and test in that order.
- `docker compose ps` shows the local containers and their health.

Package tests are per package and need no database: `@teekirol/shared-types` checks the
contracts and fixtures, `@teekirol/integrations` runs every adapter suite against fixture
providers, fakes and fixture signing keys, `@teekirol/api` checks the local booking fixture
ledger and the channel callback controllers, and `@teekirol/web` checks the chat route's
loader and action. Nothing in the default workflow contacts a booking, messaging, or payment
backend.

The API's concierge booking composition writes its fixture ledger to a local JSON file,
`.concierge/booking-fixture.json` by default, relative to the working directory. Set
`CONCIERGE_BOOKING_FIXTURE_FILE` to move it. It is a development and test aid; production
configuration is not defined yet.

To run the AI service outside Docker, stop its container with `docker compose stop ai-service`, then run:

```sh
python3 -m venv apps/ai-service/.venv
apps/ai-service/.venv/bin/pip install -r apps/ai-service/requirements.txt
apps/ai-service/.venv/bin/uvicorn app.main:app --app-dir apps/ai-service --reload
```

## Adapters

`@teekirol/integrations` exposes each adapter family through a package subpath. The
`pnpm test` suite exercises fixture providers, in-memory stores, and fixture signing keys.

| Subpath | Locally verified | Still needs a provider |
| --- | --- | --- |
| `.`, `./booking`, `./identity`, `./channels/web-chat` | booking connector, verification provider, web chat session, deduplication, transcript and view | booking and identity verification sandboxes |
| `./refund` | refund connector, wire contract, sandbox provider, timeout and replay behaviour | a refund provider account and credentials |
| `./card-replacement` | connector, parameter and quote rules, fixture provider | a card provider account and credentials |
| `./channels/email` | callback authentication, threading, duplicate delivery, outbound consent | a provider callback secret, sender domain and delivery webhook |
| `./channels/sms` | signature and replay guard, normalisation, consent, replies, workflow | an SMS sender and a provider callback secret |
| `./channels/voice` | callback authorisation, Australian callbacks, consent, disconnect recovery | a provisioned Australian number and telephony credentials |
| `./channels/whatsapp` | webhook signature, inbound and outbound messages, continuity | a business account, app secret and display number |

`CONCIERGE_MODE=fixture` enables the booking web chat, PostgreSQL case store, and local operator
queue. Refund and card replacement still need runtime wiring. Email, SMS, voice, and WhatsApp
include signed callback controllers that require provider configuration and registration.

## Design and brand kit

Read [DESIGN.md](DESIGN.md) before implementing web UI. Open the [visual kit](docs/brand/index.html) directly in a browser to see the palette, type scale, and sample workflow components. The [CSS tokens](apps/web/app/styles/tokens.css) are ready to import when applying the kit to the web app.

## Repository layout

- `apps/web`: Remix dashboard starter
- `apps/api`: NestJS API starter
- `apps/ai-service`: FastAPI service starter
- `packages/db`: Prisma schema, migrations, and client
- `packages/shared-types`: shared Zod schemas and types
- `packages/workflow-engine`: deterministic workflow logic
- `packages/integrations`: external adapters and webhook verification
- `packages/ui`: shared React components

See the [pilot rehearsal](tests/acceptance/pilot/README.md) and [launch acceptance results](tests/acceptance/RESULTS.md) for verification and remaining dependencies.
