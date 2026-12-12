/**
 * The public-bootstrap gate and the mount readiness of the Conversations API.
 *
 * There are exactly two postures, and the pilot is never entered by accident:
 *
 * - `CONCIERGE_CONVERSATIONS_API_ENABLED` absent, empty, `false` or `0`: nothing here decides
 *   anything, and the baseline or the fixture pilot starts exactly as it did, with no Conversations
 *   registration, no pre-parser adapter and no v1 route at all.
 * - `true` or `1`: the enabled local fixture. Only that explicit value selects the enabled path; a
 *   value no reader could interpret is refused before any listener is opened rather than guessed at.
 *
 * The enabled path composes the existing foundation and its programmatic fixture stages, and then
 * *proves* the deployment before it mounts a single route. Three stages, all with fixed sentences:
 *
 * 1. `assertConversationsHttpFixtureConfig` decides on configuration alone, before the composition is
 *    constructed: fixture mode, a literal loopback listener, a signed loopback AI origin on a literal
 *    numeric address, a positive maintenance cadence a timer can hold, two named PostgreSQL databases
 *    that are not the same one and are both named by a literal numeric loopback address, the explicit
 *    offline provisioning manifest, and a scope ceiling the eight routes fit in. The legacy `localhost`
 *    spelling the flag-off configuration accepts is not one of these: an enabled fixture resolves
 *    nothing on its own behalf.
 * 2. `assertConversationsHttpMountServices` verifies the composed services the eight routes answer
 *    through, once the composition succeeded.
 * 3. `probeConversationsHttpMount` reads what only a running deployment can answer: the application
 *    migration this surface needs, the fixture provider's own ledger schema, the positive Guardrails
 *    revision in force, the manifest's live kids for its exact principal — whose *union* carries the
 *    scope union the routes need, and at least one of which carries read and send together for a
 *    protected continuation — and the reachable deterministic assistant, which answers that it serves
 *    a held reply only to a call this deployment itself signed, so the signing material matches rather
 *    than merely being reported as switched on.
 *
 * Nothing here prints, returns or embeds a URL, a DSN, a key, a SQL statement, a row or a manifest
 * field. Every refusal is a fixed sentence naming the variable or the stage, and any client this
 * module opens is closed again before the refusal leaves it.
 */
import { PrismaClient, type ConversationScope } from '@teekirol/db';
import { serviceBoundaryHeaders } from '@teekirol/guardrails';

import {
  CONCIERGE_MODE,
  type ConciergeConfig,
} from '../concierge/config.js';

import type { ConversationFixtureConfig } from './config.js';
import {
  DATABASE_VARIABLE,
  checkLoopbackDatabaseUrl,
  checkLoopbackDatabaseUrlFor,
} from './database-url.js';
import type { ConversationsHttpFixtureConfig } from './fixture-http-config.js';
import type { ConversationFoundation } from './foundation.js';
import { readFixtureProvisioningFile } from './provisioning.js';
import { FIXTURE_LEDGER_VARIABLE } from './fixture-issuance-ledger.js';
import { CONVERSATION_REQUIRED_SCOPES, toPrismaScope } from './scopes.js';

/** The one variable this gate reads. Nothing else in the process consults it. */
export const CONVERSATIONS_API_FLAG = 'CONCIERGE_CONVERSATIONS_API_ENABLED';

export type ConversationsApiGate =
  /** Absent or false: the ordinary baseline/pilot starts exactly as before. */
  | { readonly kind: 'off' }
  /** The explicit enabled local fixture: the ordinary pilot plus the v1 surface. */
  | { readonly kind: 'enabled' }
  /** The request cannot be honoured; `diagnostic` is printed and the process exits nonzero. */
  | { readonly kind: 'refused'; readonly diagnostic: string };

/**
 * Decide the flag once, before anything boots.
 *
 * Only `true` and `1` opt in, and only absent, empty, `false` and `0` leave the ordinary
 * applications alone. An unrecognised value is neither: it is refused here, before a client, a
 * composition or a listener exists, so a typo cannot silently open a surface.
 */
export function readConversationsApiGate(
  env: NodeJS.ProcessEnv = process.env,
): ConversationsApiGate {
  const raw = env[CONVERSATIONS_API_FLAG]?.trim() ?? '';
  if (raw === '' || raw === 'false' || raw === '0') return { kind: 'off' };
  if (raw === 'true' || raw === '1') return { kind: 'enabled' };
  return {
    kind: 'refused',
    diagnostic: `${CONVERSATIONS_API_FLAG} must be true or false: only true (or 1) enables the local fixture surface, and an unrecognised value cannot be read as either.`,
  };
}

/**
 * A refusal this module can answer before it has mounted anything.
 *
 * The issues are fixed sentences owned by this module: no configured value, key, DSN, statement or
 * row is ever quoted, so a boot failure on this path is safe to print.
 */
export class ConversationsHttpReadinessError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`the Conversations HTTP surface is refused for this composition:\n- ${issues.join('\n- ')}`);
    this.name = 'ConversationsHttpReadinessError';
    this.issues = [...issues];
  }
}

/**
 * The scope union the mounted routes need between them.
 *
 * It is derived from the same table the authenticator uses for one operation, so a route cannot
 * require a scope this deployment has not approved and proved.
 */
export const CONVERSATIONS_HTTP_USABLE_SCOPES: readonly ConversationScope[] = (() => {
  const scopes: ConversationScope[] = [];
  for (const list of Object.values(CONVERSATION_REQUIRED_SCOPES)) {
    for (const wire of list) {
      const stored = toPrismaScope(wire);
      if (stored !== null && !scopes.includes(stored)) scopes.push(stored);
    }
  }
  return scopes;
})();

/**
 * Whether one grant set can serve all eight routes inside the approved ceiling.
 *
 * A set that reaches outside the ceiling was not approved by it, and a set that misses a scope of the
 * union would answer that route `403` for every caller — so neither is a deployment this surface may
 * mount. The boot measures the union of the manifest's live kids with it; no request is ever given
 * more than the one kid it presents.
 */
export function grantCoversUsableScopes(
  effective: readonly ConversationScope[],
  ceiling: readonly ConversationScope[],
): boolean {
  if (!effective.every((scope) => ceiling.includes(scope))) return false;
  return CONVERSATIONS_HTTP_USABLE_SCOPES.every((scope) => effective.includes(scope));
}

/** The shape check of two scope lists that have to name the same set. */
function sameScopes(left: readonly ConversationScope[], right: readonly ConversationScope[]): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(right);
  return left.every((scope) => set.has(scope));
}

/**
 * The one upper bound a maintenance interval may name: what a Node timer can actually hold.
 *
 * `setTimeout` stores its delay in a signed 32-bit integer, so anything above `2^31 - 1`
 * milliseconds is not an interval this process can drive. That is the real bound rather than a
 * cadence this module picked: a configured value below it is the deployment's own choice.
 */
const MAX_MAINTENANCE_CADENCE_MS = 2 ** 31 - 1;

/**
 * The literal addresses the enabled surface may bind or connect to.
 *
 * The configuration's own helper also accepts the *name* `localhost`, which is what the legacy
 * applications have always accepted and what the flag-off configuration keeps. An enabled fixture is
 * different: every address it binds or opens has to be the address this process proved, so a name
 * that whatever resolver is installed would answer is refused here. The set holds the spellings both
 * of those questions use — a configured listener host, and a URL's host (which keeps the brackets of
 * an IPv6 literal) — and nothing else about the legacy configuration changes.
 */
const LITERAL_LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '[::1]']);

/** The host of one absolute URL, or null when the value is not one. */
function urlHost(value: string): string | null {
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

export interface ConversationsHttpFixtureConfigInput {
  readonly config: ConciergeConfig;
  readonly conversations: ConversationFixtureConfig;
  readonly http: ConversationsHttpFixtureConfig;
}

/**
 * The configuration stage: everything the enabled surface needs before a row is read.
 *
 * It reads the already-loaded configuration and nothing else, so the caller can run it before the
 * composition exists: a deployment that fails here never opens a client, a pool or a listener. The
 * composition's own foundation and fixture gates stay in force; this stage only adds the decisions
 * the *HTTP* surface needs on top of them, so nothing here relaxes a check those gates already make
 * (the literal loopback AI origin, for one, is the foundation's own).
 */
export function assertConversationsHttpFixtureConfig(
  input: ConversationsHttpFixtureConfigInput,
): void {
  const { config, conversations, http } = input;
  const issues: string[] = [];

  if ((config.mode as string) !== CONCIERGE_MODE) {
    issues.push(
      `the enabled Conversations API is a local fixture only: CONCIERGE_MODE must be ${JSON.stringify(CONCIERGE_MODE)}`,
    );
  }
  if (!LITERAL_LOOPBACK_ADDRESSES.has(config.listenerHost)) {
    issues.push(
      'the enabled Conversations API binds a literal loopback address only: CONCIERGE_HOST must be 127.0.0.1 or ::1, a name this process would have to resolve',
    );
  }
  if (config.ai.signingSecret === null) {
    issues.push(
      'the local assistant answers only a signed tenant scope: CONCIERGE_AI_BOUNDARY_KEY (or the configured service token it defaults to) is required',
    );
  }
  // The maintenance cadence is what drains an admitted turn, claims the one issue call and settles
  // a slot. A zero, negative or unbounded cadence would register the surface over services nothing
  // drives, or drive them at an interval a timer cannot hold.
  const cadence = config.recoveryIntervalMs;
  if (!Number.isSafeInteger(cadence) || cadence <= 0 || cadence > MAX_MAINTENANCE_CADENCE_MS) {
    issues.push(
      'the maintenance cadence must be a positive bounded number of milliseconds: nothing else drives the admitted turns, the issuance lifecycle or the proof settlement',
    );
  }

  const application = checkLoopbackDatabaseUrl(config.databaseUrl);
  if (!application.ok) issues.push(application.issue);
  const ledger = checkLoopbackDatabaseUrlFor(FIXTURE_LEDGER_VARIABLE, http.ledgerDsn);
  if (!ledger.ok) {
    issues.push(ledger.issue);
  } else {
    // The generic loopback rule also accepts the *name* `localhost`, which is right for the legacy
    // flag-off configuration. The enabled fixture opens these clients itself, so each address it
    // connects to is named by a literal numeric spelling here: nothing is resolved on its behalf.
    const ledgerHost = urlHost(ledger.url);
    if (ledgerHost === null || !LITERAL_LOOPBACK_ADDRESSES.has(ledgerHost)) {
      issues.push(
        `${FIXTURE_LEDGER_VARIABLE} must name a literal numeric loopback address (127.0.0.1 or ::1): this process opens the provider ledger itself`,
      );
    }
    if (application.ok) {
      const applicationDatabase = checkLoopbackDatabaseUrlFor(DATABASE_VARIABLE, config.databaseUrl);
      if (applicationDatabase.ok && applicationDatabase.database === ledger.database) {
        issues.push(
          `${FIXTURE_LEDGER_VARIABLE} must name a database other than the application's: the fixture provider owns its own ledger`,
        );
      }
    }
  }

  const applicationHost = urlHost(config.databaseUrl);
  if (applicationHost === null || !LITERAL_LOOPBACK_ADDRESSES.has(applicationHost)) {
    issues.push(
      `${DATABASE_VARIABLE} must name a literal numeric loopback address (127.0.0.1 or ::1): this process opens the connection itself, so a host name would be resolved by whatever resolver it uses`,
    );
  }
  const assistantHost = urlHost(config.ai.baseUrl);
  if (assistantHost === null || !LITERAL_LOOPBACK_ADDRESSES.has(assistantHost)) {
    issues.push(
      'CONCIERGE_AI_URL must be a literal numeric loopback origin (127.0.0.1 or ::1): the local assistant is addressed, never resolved by name',
    );
  }

  if (conversations.provisioningFile === null) {
    issues.push(
      'an explicit offline provisioning manifest is required: name it with CONVERSATIONS_PROVISIONING_FILE so this process can prove a live kid instead of provisioning one',
    );
  }

  // The ceiling has to be one the eight routes fit in: a deployment whose approved scopes stop short
  // of the union would mount routes nothing can ever call.
  const missing = CONVERSATIONS_HTTP_USABLE_SCOPES.filter(
    (scope) => !conversations.scopeCeiling.includes(scope),
  );
  if (missing.length > 0) {
    issues.push(
      'CONVERSATIONS_FIXTURE_SCOPE_CEILING must approve every scope the eight declared operations need: start, send, read and verify',
    );
  }

  if (issues.length > 0) throw new ConversationsHttpReadinessError(issues);
}

export interface ConversationsHttpMountServicesInput {
  readonly foundation: ConversationFoundation;
}

/**
 * The composed services the eight routes answer through.
 *
 * Presence only: this stage reads no row and calls no service, so it is the cheap post-composition
 * check that a mount over a foundation missing a stage is refused rather than answering 503 for a
 * declared operation.
 */
export function assertConversationsHttpMountServices(
  input: ConversationsHttpMountServicesInput,
): void {
  const { foundation } = input;
  const issues: string[] = [];

  // The attached read and the handoff request are composed together, so the handoff's presence is
  // the attached read's proof.
  if (foundation.proof === null) {
    issues.push(
      'the proof service is required: submit, the exact retry and the completer are three of the eight declared operations',
    );
  }
  if (foundation.lifecycle === null) {
    issues.push(
      'the issuance lifecycle is required: a submitted code can only be settled against a challenge this deployment issued',
    );
  }
  if (foundation.handoff === null) {
    issues.push(
      'the attached-case read and the handoff request are required: a case-attached conversation is projected and handed off through them',
    );
  }
  if (issues.length > 0) throw new ConversationsHttpReadinessError(issues);
}

/** One bounded answer of the reachable, signed held-reply readiness read of the local assistant. */
export interface AssistantHeldReplyReadinessAnswer {
  readonly status?: unknown;
  readonly provider?: unknown;
  readonly requestBinding?: unknown;
  readonly heldReply?: unknown;
}

/** The one signed, read-only, bodiless probe of the local assistant, bounded in time and in bytes. */
const ASSISTANT_PROBE_TIMEOUT_MS = 5_000;
const ASSISTANT_PROBE_MAX_BYTES = 16 * 1024;

/**
 * The route that answers the fixed held-reply status, and nothing else.
 *
 * It is a bodiless `GET` under the same signed tenant binding as a draft, so reaching it at all
 * proves the two runtimes derive one signing key from one secret: an assistant that merely reports
 * "signed" mode has proved nothing about the material this process signs with.
 */
const HELD_REPLY_READINESS_PATH = '/v1/held-replies/readiness';

/**
 * The decision of the assistant's own fixed held-reply status answer.
 *
 * The four fields are the four things this surface depends on: a fixture that is actually opted in,
 * the deterministic provider, a signed request binding, and — because only a correctly signed call
 * is answered at all — signing material that matches this deployment's. A field this service did
 * not report is not assumed to hold: an assistant that cannot prove a condition is refused rather
 * than trusted.
 */
export function assistantHeldReplyReadinessRefusal(answer: unknown): string | null {
  if (typeof answer !== 'object' || answer === null) {
    return 'the local assistant held-reply readiness probe did not answer a status document';
  }
  const described = answer as AssistantHeldReplyReadinessAnswer;
  if (described.status !== 'ok') {
    return 'the local assistant reports that it cannot serve a held reply for this deployment';
  }
  if (described.provider !== 'deterministic') {
    return 'the local assistant is not the deterministic fixture provider this surface signs for';
  }
  if (described.requestBinding !== 'signed') {
    return 'the local assistant does not require the signed request binding';
  }
  if (described.heldReply !== 'fixture') {
    return 'the local assistant has not opted into its held-reply fixture: a held turn could not be drafted';
  }
  return null;
}

export interface ConversationsHttpMountProbeInput extends ConversationsHttpFixtureConfigInput {
  readonly foundation: ConversationFoundation;
  /** The Guardrails revision in force for this company, read through the composition's own service. */
  readonly activeRevision: (companyId: string) => Promise<number>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
}

/**
 * The mount readiness, in the order the surface depends on it.
 *
 * The composed services are verified first, then every database read and one assistant read follow.
 * Each step answers with a fixed sentence or nothing, and every client this module opens is closed in
 * a `finally`, so a refusal at the third step leaves the first two connections closed rather than
 * dangling into a boot that is about to exit.
 */
export async function probeConversationsHttpMount(
  input: ConversationsHttpMountProbeInput,
): Promise<ConversationsHttpMountReport> {
  assertConversationsHttpMountServices({ foundation: input.foundation });

  const application = await probeApplicationSchema(input.config.databaseUrl);
  if (application !== null) throw new ConversationsHttpReadinessError([application]);

  const ledger = await probeProviderLedger(input.http.ledgerDsn);
  if (ledger !== null) throw new ConversationsHttpReadinessError([ledger]);

  const revision = await readActiveRevision(input);
  if (typeof revision === 'string') throw new ConversationsHttpReadinessError([revision]);

  const provisioned = await probeProvisioning(input);
  if (provisioned !== null) throw new ConversationsHttpReadinessError([provisioned]);

  const assistant = await probeLocalAssistant(input);
  if (assistant !== null) throw new ConversationsHttpReadinessError([assistant]);

  return { guardrailsRevision: revision };
}

/** What the readiness read established, for one bounded startup line. */
export interface ConversationsHttpMountReport {
  /** The Guardrails revision in force. Never zero: a stored revision has to be in force. */
  readonly guardrailsRevision: number;
}

/**
 * The one application migration this surface needs.
 *
 * The mounted routes spend a fixed-window budget before they answer, so the migration that creates
 * its table and bucket group has to be applied. The check reads the catalogue and nothing else: no
 * table is written, no row is read and no statement reaches a diagnostic.
 */
async function probeApplicationSchema(databaseUrl: string): Promise<string | null> {
  const client = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const tables = await client.$queryRaw<{ present: boolean }[]>`
      SELECT to_regclass('"ConversationHttpBudget"') IS NOT NULL AS present
    `;
    const groups = await client.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ConversationHttpBucketGroup') AS present
    `;
    return tables[0]?.present === true && groups[0]?.present === true
      ? null
      : 'the application database does not carry the Conversations HTTP budget migration: its table and bucket group are absent';
  } catch {
    return 'the application database could not be read for the Conversations HTTP budget migration';
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The fixture provider's own ledger schema.
 *
 * The ledger is a database of its own — the address check and the composition's own gate both
 * refuse the application's — and its four append-only tables are created beside the app's migrations
 * rather than by them, so a missing schema is exactly what a readiness check has to catch here. All
 * four are probed: the issue call and the proof check each own an invocation table and an outcome
 * table, and a composition with any of them missing would fail inside a customer's request.
 */
async function probeProviderLedger(ledgerDsn: string): Promise<string | null> {
  const checked = checkLoopbackDatabaseUrlFor(FIXTURE_LEDGER_VARIABLE, ledgerDsn);
  if (!checked.ok) return checked.issue;
  const client = new PrismaClient({ datasourceUrl: checked.url });
  try {
    const rows = await client.$queryRaw<
      {
        issuanceInvocation: boolean;
        issuanceAcceptance: boolean;
        proofInvocation: boolean;
        proofResult: boolean;
      }[]
    >`
      SELECT
        to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
        to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
        to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
        to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"
    `;
    const row = rows[0];
    return row !== undefined &&
      row.issuanceInvocation === true &&
      row.issuanceAcceptance === true &&
      row.proofInvocation === true &&
      row.proofResult === true
      ? null
      : 'the fixture provider ledger does not carry its own schema: one of its invocation or acceptance tables is absent';
  } catch {
    return 'the fixture provider ledger could not be read for its own schema';
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The Guardrails revision in force.
 *
 * A stored revision has to be in force, so the answer must be positive: the issuance lifecycle reads
 * the stored revision inside its own transaction and answers `unavailable` when the company has
 * published none, which would refuse every submitted code of a mounted surface. Revision zero is
 * that absent state, not a published one.
 */
async function readActiveRevision(
  input: ConversationsHttpMountProbeInput,
): Promise<number | string> {
  try {
    const revision = await input.activeRevision(input.conversations.companyId);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      return 'Guardrails has no stored revision in force for this company: a submitted code could not be settled under the published rules';
    }
    return revision;
  } catch {
    return 'the Guardrails revision in force could not be read for this company';
  }
}

/**
 * The offline manifest, its live kids, and the scope union those kids carry between them.
 *
 * This process never provisions: it reads the explicit protected manifest, proves it describes this
 * composition's company, endpoint and ceiling, and then proves which of its kids are live credentials
 * *right now* for the manifest's exact principal — through the same authenticator a request uses, so
 * the check is the credential path and not a second opinion about it.
 *
 * A manifest may legitimately name more than one kid: the approved overlap rotation provisions a
 * narrow successor beside the kid it will replace, and the retired one may already have expired. The
 * readiness question is therefore asked across the *union* of the live kids, in the sense the routes
 * actually have it — every wire scope is available from some live kid, and at least one live kid
 * holds read *and* send together, because a protected continuation is projected and answered on one
 * receipt-bound credential. No individual request is ever given more than the one kid it presents:
 * this is an availability measurement, and authentication still decides per request on the persisted
 * kid. The union has to stay inside the declared ceiling, which every kid's own grant already does.
 *
 * The manifest is read in its read-only mode, so a kid an earlier rotation already expired does not
 * refuse the whole document; live authentication, not the file, decides which kids are usable.
 * Nothing read here is returned, printed or recorded beyond the boolean.
 */
async function probeProvisioning(
  input: ConversationsHttpMountProbeInput,
): Promise<string | null> {
  const file = input.conversations.provisioningFile;
  if (file === null) {
    return 'an explicit offline provisioning manifest is required: this process proves a live kid instead of provisioning one';
  }
  const read = readFixtureProvisioningFile(file, input.now?.() ?? new Date(), {
    allowExpiredKids: true,
  });
  if (!read.ok) {
    return 'the explicit provisioning manifest is not a readable local fixture document';
  }
  const document = read.document;
  if (document.companyId !== input.conversations.companyId) {
    return 'the provisioning manifest names another company';
  }
  if (document.endpoint !== input.conversations.endpoint) {
    return 'the provisioning manifest names another endpoint';
  }
  if (!sameScopes(document.scopeCeiling, input.conversations.scopeCeiling)) {
    return 'the provisioning manifest declares another scope ceiling';
  }

  const liveScopes = new Set<ConversationScope>();
  let live = 0;
  let continuationGrant = false;
  for (const kid of document.kids) {
    const parsed = input.foundation.authenticator.parseAuthorization(`Bearer tkc_${kid.kid}.${kid.secret}`);
    if (!parsed.ok) continue;
    try {
      const outcome = await input.foundation.authenticator.authenticateCredential(parsed.credential);
      // A kid the persisted rows no longer accept — expired, revoked or gone — is simply not live.
      if (!outcome.ok) continue;
      const { access } = outcome;
      if (
        access.companyId !== document.companyId ||
        access.principalId !== document.principalId ||
        access.endpoint !== document.endpoint
      ) {
        return 'a live credential of the provisioning manifest is provisioned for another principal or endpoint';
      }
      if (access.kidId !== kid.kid) {
        return 'a manifest kid authenticated as another provisioned kid';
      }
      live += 1;
      for (const scope of access.scopes) liveScopes.add(scope);
      if (
        access.scopes.includes('conversations_read') &&
        access.scopes.includes('conversations_send')
      ) {
        continuationGrant = true;
      }
    } catch {
      return 'the live credential of the provisioning manifest could not be verified';
    }
  }

  if (live === 0) {
    return 'no kid of the provisioning manifest is a live credential of this composition: this process never provisions on restart';
  }
  const union = [...liveScopes];
  if (!union.every((scope) => document.scopeCeiling.includes(scope))) {
    return 'a live kid of the provisioning manifest holds a scope outside the ceiling it declares';
  }
  if (!CONVERSATIONS_HTTP_USABLE_SCOPES.every((scope) => liveScopes.has(scope))) {
    return 'the live kids of the provisioning manifest do not hold the scope union the eight declared operations need between them';
  }
  if (!continuationGrant) {
    return 'no live kid of the provisioning manifest holds read and send together: a protected view or reply could be neither projected nor answered';
  }
  return null;
}

/**
 * The reachable, enabled, deterministic assistant, proved under this deployment's own signature.
 *
 * The probe is the assistant's fixed held-reply readiness answer: a bodiless `GET` carrying the four
 * signed tenant-binding headers, signed with the configured boundary secret for this composition's
 * own company. Only an assistant that derives the same key from the same secret answers it, so what
 * is proved is the signing material itself rather than a report that signing is switched on. It
 * drafts nothing, reads no model, input or case, records nothing, follows no redirect and reads at
 * most a bounded number of response bytes, so readiness never costs the service a draft and never
 * buffers an answer this module did not bound.
 */
async function probeLocalAssistant(
  input: ConversationsHttpMountProbeInput,
): Promise<string | null> {
  const secret = input.config.ai.signingSecret;
  if (secret === null) {
    return 'the local assistant is asked under a signed tenant scope: the request-binding secret is required';
  }
  const headers: Record<string, string> = { accept: 'application/json' };
  if (input.config.ai.token !== null) headers.authorization = `Bearer ${input.config.ai.token}`;
  try {
    // The same helper the client signs its calls with: the exact method, path, tenant and empty
    // body, so a key that does not match the assistant's own cannot produce an accepted header. The
    // issue time is stamped from the real clock, not an injected fixture instant, because the
    // assistant refuses a binding that is outside its own short skew window.
    Object.assign(
      headers,
      serviceBoundaryHeaders({
        secret,
        method: 'GET',
        path: HELD_REPLY_READINESS_PATH,
        companyId: input.conversations.companyId,
        body: '',
      }),
    );
  } catch {
    return 'the local assistant readiness probe could not be signed with the configured boundary secret';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASSISTANT_PROBE_TIMEOUT_MS);
  try {
    const response = await (input.fetchImpl ?? fetch)(
      `${input.config.ai.baseUrl}${HELD_REPLY_READINESS_PATH}`,
      {
        method: 'GET',
        headers,
        signal: controller.signal,
        // A status read is never moved to another origin by the answer it is reading.
        redirect: 'manual',
      },
    );
    if (!response.ok) {
      return 'the local assistant did not answer its held-reply readiness probe: the signed tenant scope was not accepted for this company';
    }
    const text = await readBoundedText(response, ASSISTANT_PROBE_MAX_BYTES);
    if (text === null) {
      return 'the local assistant readiness probe answered more than this readiness check reads';
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return 'the local assistant readiness probe did not answer JSON';
    }
    return assistantHeldReplyReadinessRefusal(parsed);
  } catch {
    return 'the local assistant could not be reached on its loopback origin';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * At most `maxBytes` of a response body, or `null` when the answer is larger.
 *
 * A declared length is checked before a byte is read and the stream is abandoned as soon as the bound
 * is crossed, so an unbounded or lying answer cannot be buffered by this process.
 */
async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) return null;
  const body = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      received += value.byteLength;
      if (received > maxBytes) return null;
      chunks.push(Buffer.from(value));
    }
  } finally {
    // Whether the bound was crossed or the answer ended, this reader holds nothing more.
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}
