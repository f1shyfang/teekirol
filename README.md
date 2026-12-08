# teekirol

teekirol is a starter monorepo for a customer experience platform. It contains a Remix web app, a NestJS API, a FastAPI AI service, and shared packages for the database, workflow engine, integrations, types, and UI.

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
