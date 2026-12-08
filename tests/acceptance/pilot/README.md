# Local concierge booking pilot

`pnpm test:pilot` drives the Remix web chat through the Nest API, FastAPI, PostgreSQL, and a durable booking fixture. It stops the API after a confirmed change, restarts it, and verifies that the case keeps its reference and that a repeat confirmation creates no extra charge.

## Run the rehearsal

Use Node 22 or later, pnpm 10.12.1, Python 3.12 or later, and an isolated PostgreSQL 16 database. The commands below use the local PostgreSQL service in Docker Compose.

```sh
pnpm install --frozen-lockfile
docker compose up -d --wait postgres
docker compose exec postgres createdb -U kingfisher teekirol_pilot
export DATABASE_URL='postgresql://kingfisher:kingfisher@127.0.0.1:5432/teekirol_pilot?schema=public'
pnpm --filter @teekirol/db db:migrate:deploy

python3 -m venv apps/ai-service/.venv
apps/ai-service/.venv/bin/pip install -r apps/ai-service/requirements.txt

pnpm build
pnpm test:pilot
```

The rehearsal starts its own API, web, and AI processes. Use available loopback ports. To choose another Python interpreter, set `PILOT_PYTHON` to its executable path.

| Process | Default port | Override |
| --- | ---: | --- |
| API | 13101 | `PILOT_API_PORT` |
| Web | 13111 | `PILOT_WEB_PORT` |
| AI | 18000 | `PILOT_AI_PORT` |

The runner creates a fixture verification code and local service and operator tokens. It writes booking, chat session, and verification data to a temporary directory, which it removes when finished. Set `CONCIERGE_FIXTURE_DIR` to an empty directory to retain the files for inspection.

## Evidence

The checks cover health and pilot startup configuration, internal AI authentication, a confirmation refused for the missing acknowledgement and the field error the page then shows, booking confirmation and fee, API restart and case resume, repeat confirmation, lost availability with a fresh option that is reported once, and operator takeover and release. The runner compares the operation and reference in PostgreSQL with the change and charge in the separate booking ledger.

The launch criteria require additional evidence from the live channels and provider sandboxes, including an inbound call to a provisioned Australian local number. See the [acceptance results](../RESULTS.md).
