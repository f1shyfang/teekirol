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

The rehearsal retries a stored inbound message after an API restart, including two simultaneous submissions. It also restores a missing reply to a paid confirmation and checks the original booking reference and fee. It verifies that a question about deciding later leaves the booking alone, that a withdrawn offer stays withdrawn across restart and reselection, and that an expired browser session hides prior messages until the customer verifies again.

It also exercises startup and authentication, the confirmation form and fee, case resume, repeat confirmation, lost availability, and operator takeover and release. The runner compares the operation and reference in PostgreSQL with the change and charge in the separate booking ledger.

The operator queue must show `request_opened` before verification and after an incorrect code. A successful challenge advances the case to `identity_verified`. Verifying again to read a resolved case must preserve the later milestone and its original timestamp.

The launch criteria require additional evidence from the live channels and provider sandboxes, including an inbound call to a provisioned Australian local number. See the [acceptance results](../RESULTS.md).
