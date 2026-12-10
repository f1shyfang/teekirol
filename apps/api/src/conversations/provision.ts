import { PrismaClient } from '@teekirol/db';

import {
  CONVERSATION_FIXTURE_ENV,
  ConversationFixtureConfigError,
  loadConversationFixtureConfig,
  type ConversationFixtureConfig,
} from './config.js';
import { provisionConversationAccess, readFixtureProvisioningFile } from './provisioning.js';
import { toWireScopes } from './scopes.js';
import { PrismaConversationStore } from './store.js';

/**
 * The one executable entry of offline fixture provisioning.
 *
 * It is a command, not a route: no Nest application, no HTTP listener, no worker and no import of
 * anything that mounts one. What it does is fixed and small — read the deployment posture, prove
 * that the database it is about to write to is loopback, read the protected manifest, provision,
 * report, exit — and each step fails closed.
 *
 * The posture it validates is the *startup* posture: the same loader the service uses, so the
 * posture (`local_fixture`), the company, the endpoint, the ceiling and the credential keyring are
 * exactly the ones the deployment was configured with. A manifest for another company, another
 * endpoint or a wider ceiling is refused by `provisionConversationAccess`, and this entry adds the
 * two checks the provisioner cannot make for itself: the manifest must be configured at all, and
 * `DATABASE_URL` must name loopback PostgreSQL with no query or fragment, so no override can move
 * the connection off loopback or change how it is established.
 *
 * Output is redacted by construction. The bearer secret, its keyed digest, the key material and
 * the database DSN are never printed. A posture or manifest refusal prints its fixed code and
 * nothing else: those loaders quote configured key versions and unknown JSON keys in their
 * sentences, and untrusted text of either kind is not this entry's to print. The database-URL
 * refusal is a sentence this module owns, so it is printed. The kid, the principal, the company,
 * the endpoint and the grants are printed too, because an operator needs them to hand the
 * credential reference to the partner, and the kid is already the public half of the bearer token.
 *
 * Run it as `node dist/conversations/provision.js` from a built `@teekirol/api`, or as
 * `pnpm --filter @teekirol/api exec tsx src/conversations/provision.ts`. Exit code `0` means the
 * manifest is provisioned (including the no-op re-run of an identical one); `1` means the run was
 * refused or failed, and nothing was committed.
 */

const ENTRY = 'conversations-provision';
const DATABASE_VARIABLE = 'DATABASE_URL';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export type DatabaseUrlResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly issue: string };

/**
 * The database URL this process is allowed to use: loopback PostgreSQL, and nothing else.
 *
 * Query parameters are refused outright. `host`, `hostaddr`, `options`, `sslmode` and the rest are
 * connection overrides, so a URL that could still redirect the connection is not a loopback URL.
 * The URL is returned unparsed-normalised so the driver sees exactly what was configured, and it
 * is never logged.
 */
export function readLoopbackDatabaseUrl(env: NodeJS.ProcessEnv): DatabaseUrlResult {
  const raw = env[DATABASE_VARIABLE]?.trim() ?? '';
  if (raw === '') {
    return { ok: false, issue: `${DATABASE_VARIABLE} is required: this provisioner has no default database` };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, issue: `${DATABASE_VARIABLE} must be a postgresql URL` };
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) {
    return { ok: false, issue: `${DATABASE_VARIABLE} must be a postgresql URL` };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return {
      ok: false,
      issue: `${DATABASE_VARIABLE} must point at loopback PostgreSQL: this process never opens a remote connection`,
    };
  }
  if (url.search !== '' || url.hash !== '') {
    return {
      ok: false,
      issue: `${DATABASE_VARIABLE} must carry no query or fragment: a connection override cannot change where this run connects`,
    };
  }
  if (url.pathname.length <= 1) {
    return { ok: false, issue: `${DATABASE_VARIABLE} must name a database` };
  }
  return { ok: true, url: raw };
}

export interface ProvisioningEntryIo {
  readonly log: (line: string) => void;
  readonly fail: (line: string) => void;
}

/**
 * Provision once and answer the process exit code.
 *
 * Every refusal returns before a client is created where it can, and the client is always closed.
 * An error raised by the store itself is answered as one fixed code: a driver message, a row or a
 * constraint detail never reaches the output.
 */
export async function runConversationProvisioning(
  env: NodeJS.ProcessEnv,
  io: ProvisioningEntryIo,
): Promise<number> {
  let config: ConversationFixtureConfig;
  try {
    config = loadConversationFixtureConfig(env);
  } catch (error) {
    if (!(error instanceof ConversationFixtureConfigError)) throw error;
    io.fail('refused code=invalid_configuration');
    return 1;
  }
  if (config.provisioningFile === null) {
    io.fail(
      `refused code=provisioning_file_not_configured variable=${CONVERSATION_FIXTURE_ENV.provisioningFile}`,
    );
    return 1;
  }
  const database = readLoopbackDatabaseUrl(env);
  if (!database.ok) {
    io.fail('refused code=database_url_invalid');
    io.fail(`- ${database.issue}`);
    return 1;
  }
  const manifest = readFixtureProvisioningFile(config.provisioningFile);
  if (!manifest.ok) {
    io.fail(`refused code=${manifest.reason}`);
    return 1;
  }

  io.log(`posture=${config.posture} database=loopback_postgres secrets=redacted`);
  io.log(
    `company=${config.companyId} endpoint=${config.endpoint} ceiling=${toWireScopes(config.scopeCeiling).join(',')}`,
  );

  const prisma = new PrismaClient({ datasourceUrl: database.url });
  try {
    const outcome = await provisionConversationAccess({
      store: new PrismaConversationStore(prisma),
      credentialKeys: config.credentialKeys,
      document: manifest.document,
      companyId: config.companyId,
      endpoint: config.endpoint,
      scopeCeiling: config.scopeCeiling,
    });
    if (!outcome.ok) {
      io.fail(`refused code=${outcome.reason}`);
      for (const issue of outcome.issues) io.fail(`- ${issue}`);
      return 1;
    }
    for (const kid of outcome.target.kids) {
      io.log(
        `kid=${kid.kidId} keyVersion=${kid.digestKeyVersion} scopes=${kid.scopes.join(',')} expiresAt=${kid.expiresAt ?? 'none'}`,
      );
    }
    io.log(
      `provisioned principal=${outcome.target.principalId} kids=${outcome.target.kids.length} result=ok`,
    );
    return 0;
  } catch {
    io.fail('refused code=persistence_unavailable');
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * True only when this module is the entry point: the API build emits CommonJS, so `require.main`
 * is this module exactly when `node dist/conversations/provision.js` started the process.
 * Importing the file for review or from a test binds no client and prints nothing.
 */
function isDirectExecution(): boolean {
  try {
    return typeof require !== 'undefined' && require.main === module;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runConversationProvisioning(process.env, {
    log: (line) => console.log(`${ENTRY}: ${line}`),
    fail: (line) => console.error(`${ENTRY}: ${line}`),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error(`${ENTRY}: refused code=unexpected_failure`);
      process.exitCode = 1;
    },
  );
}
