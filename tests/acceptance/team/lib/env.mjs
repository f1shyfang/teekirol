/**
 * Run identity and process environment for the team rehearsal.
 *
 * Everything here is synthetic and per-run: the callback secrets, the verification answer,
 * the operator token, the merchant reply event ids and the foreign-company ids all come from
 * `randomUUID`/`randomInt`, so a value seen in a log cannot be replayed against another run.
 * The fixture references (`fixture.merchant.step-free` and friends) stay fixed because the
 * fixture directory is built from them; they are directory references, not contact details.
 *
 * Two values are the test's own, and they are set explicitly rather than left to a default:
 *
 * - `CONCIERGE_TEAM_REPLY_HANDLE_KEY` is the local key the coordinator derives a per-send
 *   reply handle from. The ledger and the database store only its digest, so the rehearsal
 *   must know the key to reproduce the handle the merchant would answer to.
 * - `CONCIERGE_TEAM_LEDGER_DIR` is a directory, not a file: the synthetic transport writes
 *   one immutable `receipt-v1-<hash>.json` per logical send and never rewrites one.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
export const API_DIR = join(ROOT, 'apps/api');
export const WEB_DIR = join(ROOT, 'apps/web');
export const AI_DIR = join(ROOT, 'apps/ai-service');

const apiRequire = createRequire(join(API_DIR, 'package.json'));
const integrations = apiRequire('@teekirol/integrations');

/** The contract fixture the pilot config defaults to; the API resolves the same values. */
export const PILOT = integrations.PILOT_BOOKING;
export const COMPANY_ID = PILOT.companyId;

export const API_PORT = Number(process.env.TEAM_API_PORT ?? 13201);
export const WEB_PORT = Number(process.env.TEAM_WEB_PORT ?? 13211);
export const AI_PORT = Number(process.env.TEAM_AI_PORT ?? 18010);
export const API_URL = `http://127.0.0.1:${API_PORT}`;
export const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
export const AI_URL = process.env.CONCIERGE_AI_URL ?? `http://127.0.0.1:${AI_PORT}`;

/** The cookie the Remix chat route issues; the browser's only chat credential. */
export const CHAT_COOKIE = 'teekirol_chat';

/** Per-run fixture keys. Nothing here is a credential for anything outside this machine. */
export const RUN = randomUUID().slice(0, 8);
export const VERIFICATION_CODE = String(randomInt(100000, 999999));
export const OPERATOR_TOKEN = `team-operator-${randomUUID()}`;
export const OPERATOR_ID = 'eeeeeeee-0000-4000-8000-000000000002';
export const AI_TOKEN = `team-ai-${randomUUID()}`;
export const RELAY_SECRET = `team-relay-${randomUUID()}${randomUUID()}`;
export const MERCHANT_SECRET = `team-merchant-${randomUUID()}${randomUUID()}`;
/** The local key the per-send reply handle is derived from, never persisted. */
export const REPLY_HANDLE_KEY = `team-reply-handle-${randomUUID()}${randomUUID()}`;
/** The transport id the fixture provider records; the thread reference is derived from it. */
export const TRANSPORT_ID = 'synthetic-merchant-email';
/** The outreach policy release the consent freezes. */
export const TEAM_POLICY_VERSION = '1.0.0';
/** A second provider account this deployment does not serve. */
export const FOREIGN_ACCOUNT_REF = `fixture.account.other-${RUN}`;
/** A merchant principal the directory does not name. */
export const FOREIGN_PRINCIPAL_REF = `fixture.principal.other-${RUN}`;
/** The customer contact the pilot config registers; used only to check it never leaks. */
export const CUSTOMER_CONTACT = '+61412345678';

export const MERCHANT = {
  ref: 'fixture.merchant.step-free',
  displayName: 'Harbour Lane Studio',
  destinationRef: 'fixture.mailbox.harbour-lane',
  principalRef: 'fixture.principal.harbour-lane',
  accountRef: 'fixture.account.merchant-mailbox',
  directoryId: 'fixture-merchant-directory',
  directoryVersion: '2026-01-01.1',
};

/** The approved fixture question, as the shared contract fixes it. */
export const QUESTION = 'Do you offer step-free entry?';
export const MESSAGE_SUBJECT = 'Step-free entry question';

/** The receipt directory inside one fixture root; the API reads the same path. */
export function ledgerDirFor(fixtureDir) {
  return join(fixtureDir, 'merchant-ledger');
}

/** The one API configuration a scenario drives, with a fixture directory of its own. */
export function apiEnv({ fixtureDir, overrides = {} }) {
  const env = {
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: process.env.DATABASE_URL,
    PORT: String(API_PORT),
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_VERIFICATION_CONTACT: CUSTOMER_CONTACT,
    CONCIERGE_VERIFICATION_TTL_SECONDS: '900',
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_OPERATOR_ID: OPERATOR_ID,
    CONCIERGE_OPERATOR_NAME: 'Team rehearsal operator',
    CONCIERGE_AI_URL: AI_URL,
    CONCIERGE_AI_SERVICE_TOKEN: AI_TOKEN,
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    CONCIERGE_BOOKING_FIXTURE_FILE: join(fixtureDir, 'booking-fixture.json'),
    CONCIERGE_CHAT_SESSION_FILE: join(fixtureDir, 'chat-sessions.json'),
    CONCIERGE_VERIFICATION_FILE: join(fixtureDir, 'verification-records.json'),
    CONCIERGE_RECOVERY_INTERVAL_MS: '1000',
    CONCIERGE_CLAIM_LEASE_MS: '20000',
    CONCIERGE_TEAM_ENABLED: 'true',
    CONCIERGE_TEAM_LEDGER_DIR: ledgerDirFor(fixtureDir),
    CONCIERGE_TEAM_REPLY_HANDLE_KEY: REPLY_HANDLE_KEY,
    CONCIERGE_TEAM_POLICY_VERSION: TEAM_POLICY_VERSION,
    CONCIERGE_TEAM_RELAY_SECRET: RELAY_SECRET,
    CONCIERGE_TEAM_MERCHANT_SECRET: MERCHANT_SECRET,
    CONCIERGE_TEAM_MERCHANT_REF: MERCHANT.ref,
    CONCIERGE_TEAM_MERCHANT_NAME: MERCHANT.displayName,
    CONCIERGE_TEAM_DESTINATION_REF: MERCHANT.destinationRef,
    CONCIERGE_TEAM_MERCHANT_PRINCIPAL_REF: MERCHANT.principalRef,
    CONCIERGE_TEAM_ACCOUNT_REF: MERCHANT.accountRef,
    CONCIERGE_TEAM_DIRECTORY_ID: MERCHANT.directoryId,
    CONCIERGE_TEAM_DIRECTORY_VERSION: MERCHANT.directoryVersion,
    CONCIERGE_TEAM_CONSENT_TTL_SECONDS: '3600',
    CONCIERGE_TEAM_CALLBACK_TOLERANCE_SECONDS: '300',
    CONCIERGE_TEAM_CALLBACK_MAX_BYTES: '4096',
    ...overrides,
  };
  // An empty string is how the API models "this variable is not set"; keeping a key with an
  // empty value would look like a configured value to a naive reader.
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
}

export function webEnv() {
  return {
    PORT: String(WEB_PORT),
    NODE_ENV: 'production',
    CONCIERGE_API_URL: API_URL,
    // The operator console's own server-side client reads `TEEKIROL_API_URL`, which is not part
    // of the chat route's configuration. It is set here, test-only, so the console reaches the
    // same loopback API the customer channel drives.
    TEEKIROL_API_URL: API_URL,
  };
}

export function aiEnv() {
  return {
    TEEKIROL_AI_SERVICE_TOKEN: AI_TOKEN,
    TEEKIROL_AI_PROVIDER: 'deterministic',
  };
}

/**
 * The interpreter that runs the AI service.
 *
 * The repository does not carry a virtual environment; `TEAM_PYTHON` names the Python 3.12
 * environment installed outside it. The in-repo `.venv` path is only a fallback for a
 * developer who created one by hand.
 */
export function pythonPath() {
  return process.env.TEAM_PYTHON ?? join(AI_DIR, '.venv/bin/python');
}
