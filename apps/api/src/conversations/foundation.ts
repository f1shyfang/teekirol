import type { ConciergeStore, IssuanceIntent, PrismaClient } from '@teekirol/db';
import type { GuardFingerprintKey } from '@teekirol/guardrails';

import {
  CONCIERGE_MODE,
  isLoopbackHost,
  isLoopbackUrl,
  type ConciergeConfig,
} from '../concierge/config.js';
import type { ResourceDirectoryPort } from '../cases/ports.js';
import { LOCAL_VERIFICATION_CONNECTOR_ID } from '../concierge/verification.js';
import type { WebContentGate } from '../guardrails/content-gate.js';
import { ConversationAuthenticator } from './authenticator.js';
import type { BookingFactPort } from './booking-appointment.js';
import { ConversationCaseBindService } from './case-bind-service.js';
import { CONVERSATION_FIXTURE_POSTURE, type ConversationFixtureConfig } from './config.js';
import { checkLoopbackDatabaseUrl } from './database-url.js';
import { isCanonicalUuid } from './identifiers.js';
import type { FixtureIssuanceConnector } from './fixture-issuance.js';
import type { FixtureProofConnector } from './fixture-proof.js';
import { ConversationHandoffService } from './handoff-service.js';
import {
  ConversationIssuanceLifecycle,
  type IssuancePromptPublication,
} from './fixture-issuance-lifecycle.js';
import { ConversationSendService } from './intake-service.js';
import { ConversationIssuanceService } from './issuance-service.js';
import type { TranscriptPublication } from '../guardrails/transcript-writer.js';
import type { HeldReplyModelPort } from './held-reply.js';
import type { ConversationSessionLock } from './ports.js';
import { ConversationProofService, type ConversationProofSeams } from './proof-service.js';
import { ConversationReadService, type TranscriptProjectionPort } from './read-service.js';
import { ConversationRetentionService } from './retention-service.js';
import { ConversationStartService } from './start-service.js';
import { PrismaConversationStore } from './store.js';
import { ConversationWorkProcessor } from './work-processor.js';

/**
 * The Conversations application foundation, as one ordinary composition builds it.
 *
 * It is not an HTTP surface or a second composition root: it assembles the real application services
 * this checkpoint has — authentication, start, guarded send, the first-case bind, the authorized
 * pre-case read and the local drain of admitted turns — over the dependencies the ordinary concierge
 * composition already owns: its PostgreSQL client and store, its content gate and Guardrails key, its
 * configured company, booking and verification values, its `withChatSession` advisory lock and its
 * injected clock. Nothing is stubbed, no route is mounted here and no service below is started by
 * being composed.
 *
 * The option is programmatic and explicit: no environment variable turns the foundation on, and an
 * absent option leaves the baseline/pilot composition exactly as it was.
 *
 * What it composes by default, and what it composes only when asked. By default the work processor
 * drains an admitted occupied turn through the first-case bind into one *prepared* issuance intent
 * and stops there: nothing contacts a provider, records a challenge handle or a grant, publishes a
 * prompt or changes the case, and no model, booking or dispatch path is opened. Two separate
 * programmatic options each add exactly one more stage — the issuance lifecycle's one issue call,
 * activation and prompt, and the proof path's submit, exact retry and completion over that same
 * fixture provider — and neither implies the other.
 *
 * Two further programmatic options each add exactly one stage beside the proof path: the attached-case read
 * — the shared case authority, the re-checked projection of each stored message and the opaque cursor — and
 * the held turn's final reply, which drafts from one proved view with an explicitly injected model port and publishes the
 * reply through the guard, stamped and finished, with its held link and turn released. Both are inert
 * without their own option: absent them, a case-attached conversation stops at `requires_case_authorization`
 * and the continuation pass leaves every candidate queued rather than at an effect.
 *
 * What it still deliberately does not provide, and the reason **no HTTP route is ready**: any route
 * over these services — the handoff request is shared programmatically beside the attached read and is
 * served by nothing here — transport, any booking write, and a model served over a network. Nothing
 * here mounts, listens or starts itself.
 */

/** The Nest provider token the composed foundation is registered under: data, never a controller. */
export const CONVERSATION_FOUNDATION = 'teekirol.conversations.foundation';

/** The application services, each the real one this composition's dependencies support. */
export interface ConversationFoundation {
  /** Bearer/subject authentication: the credential, route scope and subject checks. */
  readonly authenticator: ConversationAuthenticator;
  /** Atomic owner-scoped start of one conversation and its start-key binding. */
  readonly start: ConversationStartService;
  /** Guarded atomic intake, its bodyless retry and the eligible continuation binding. */
  readonly send: ConversationSendService;
  /** The first-case bind of one admitted message, under the conversation's session lock. */
  readonly caseBind: ConversationCaseBindService;
  /**
   * The authorized reads of one conversation.
   *
   * Pre-case reads answer exactly as they always did. A conversation whose case is attached is refused
   * (`requires_case_authorization`) unless the explicit attached-read fixture composed the shared case
   * authority, the projection and the cursor; then its State and pages are served under that
   * authority, and still under no HTTP route.
   */
  readonly read: ConversationReadService;
  /**
   * The programmatic handoff request of one conversation, or null when no attached read was composed.
   *
   * It shares this foundation's authenticator, store, clock and trusted directory, and it answers in
   * the same transaction that proves them: the locked read-and-send grant, the conversation's lifetime,
   * the case's current proof, the guard fence and the ordinary handoff intake's one queue item commit
   * together, or nothing does. Absent the attached-read option there is no directory to prove a case
   * against, so no handoff service exists here at all — a case-attached conversation keeps the
   * `requires_case_authorization` stop. No route is mounted for it.
   */
  readonly handoff: ConversationHandoffService | null;
  /**
   * The prepared stage of challenge issuance, for the turn the work processor has just bound.
   *
   * It is an internal seam: it takes the caller's transaction and locked turn, reads the guard
   * revision and the configured resource directory, and writes the one immutable intent per (C, M).
   */
  readonly issuance: ConversationIssuanceService;
  /**
   * The local drain of this company and endpoint's admitted turns.
   *
   * It is composed with the configured tuple, the real store, the first-case bind, the prepared
   * issuance stage, the existing session lock and — when the composition explicitly supplied one —
   * the follow-up turn's seam, and it runs only when a caller asks it to: the composition's
   * maintenance cadence, or one direct bounded call. No boot, route or lifecycle hook starts it.
   *
   * A conversation's first admitted message drains into one prepared issuance intent. A subsequent
   * message of an already-proved case is an ordinary verified turn instead: it is attached to the
   * case the conversation already names and answered with one guarded reply, or with the guard's own
   * durable omission, and its slot is released. Without the follow-up seam such a message is left
   * exactly as it stands and no model, copy or placeholder outcome is reached.
   */
  readonly work: ConversationWorkProcessor;
  /**
   * The bounded maintenance pass that makes the two retention deadlines physical.
   *
   * It runs in the composition's own cadence ahead of the work drain, the issuance lifecycle and every
   * continuation, so an admission whose 24-hour recovery window has ended and a conversation past its
   * 30-day retirement are retired before anything reads them as work. Every candidate is re-read and
   * acted on in a short transaction under that conversation's existing session lock, taken outside any
   * row transaction; the scan itself holds nothing. It contacts no provider, records no verdict,
   * publishes no reply, grants no continuation and reinstates no access, and its report is counts only.
   */
  readonly retention: ConversationRetentionService;
  /**
   * The fixture-only issuance lifecycle, or null when no explicit lifecycle fixture was opted into.
   *
   * Absent by default: a preparation-only composition prepares an intent and stops, exactly as it did
   * before this option existed. When it is present it is driven by the same maintenance cadence and
   * fenced before any pool closes.
   */
  readonly lifecycle: ConversationIssuanceLifecycle | null;
  /**
   * The application-only proof path, or null when no explicit proof fixture was opted into.
   *
   * It is the three operations of the settled-code path — submit, the bodyless exact retry and the
   * completer — plus the bounded continuation pass. Absent by default: a composition with an issuance
   * fixture still activates and prompts challenges, and nothing can settle one. Its continuation pass runs
   * a held turn only when the held-reply fixture composed the model port, the guarded writer and the
   * projection; otherwise every candidate stays queued. It is data and not a controller, and no route is
   * mounted for it.
   */
  readonly proof: ConversationProofService | null;
}

/** The endpoint shape the fixture loader and the authenticator both enforce. */
const ENDPOINT_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

/**
 * A refusal this composition can answer before it has written anything.
 *
 * The issues are fixed sentences owned by this module: no configured value, key, credential or
 * database DSN is ever quoted, so a boot failure is safe to print.
 */
export class ConversationsFoundationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`the Conversations foundation is refused for this composition:\n- ${issues.join('\n- ')}`);
    this.name = 'ConversationsFoundationError';
    this.issues = [...issues];
  }
}

export interface ConversationsFoundationGateInput {
  readonly config: ConciergeConfig;
  readonly conversations: ConversationFixtureConfig;
  /** True when the composition was handed a client instead of creating its own. */
  readonly injectedPrisma?: boolean;
}

/**
 * The boot gate: the foundation is only ever composed into a literal local fixture.
 *
 * Every check is decided on configuration alone, before a client is created and before the first
 * ordinary write. The values that decide authority are judged exactly as they will be composed — no
 * trim, case-fold or other normalisation — so a configured value that is not already the effective
 * company and endpoint is refused rather than corrected.
 */
export function assertConversationsFoundationIsLocal(
  input: ConversationsFoundationGateInput,
): void {
  const { config, conversations } = input;
  const issues: string[] = [];

  // A programmatic config and option are not parsed by the loaders, so both postures are judged as
  // the strings they actually are at runtime rather than as their declared types.
  const mode: string = config.mode;
  if (mode !== CONCIERGE_MODE) {
    issues.push(
      `the composition must run in the existing ${JSON.stringify(CONCIERGE_MODE)} mode: the foundation has no other posture`,
    );
  }
  const posture: string = conversations.posture;
  if (posture !== CONVERSATION_FIXTURE_POSTURE) {
    issues.push(
      `posture must be ${JSON.stringify(CONVERSATION_FIXTURE_POSTURE)}: this checkpoint has no other Conversations posture`,
    );
  }

  // The company is compared with stored rows exactly, so it has to be the canonical UUID this
  // composition already serves. A fixture option can never choose an effective company.
  const companyId = conversations.companyId;
  if (!isCanonicalUuid(companyId)) {
    issues.push('companyId must be a canonical lowercase UUID: it is compared with stored rows exactly');
  } else if (companyId !== config.companyId) {
    issues.push('companyId must be exactly the company this composition already serves');
  }

  const endpoint = conversations.endpoint;
  if (!ENDPOINT_PATTERN.test(endpoint)) {
    issues.push('endpoint must be 1-120 characters of [A-Za-z0-9_.:-]');
  }

  // The listener is the effective address `main` binds and reports, not the raw variable.
  if (!isLoopbackHost(config.listenerHost)) {
    issues.push(
      'the listener must bind a literal loopback address: the Conversations foundation is a local fixture',
    );
  }
  // The same plain, named loopback DSN the offline provisioner accepts: no query, no fragment, no
  // unnamed database, and no remote host this process would write a company row to.
  const database = checkLoopbackDatabaseUrl(config.databaseUrl);
  if (!database.ok) issues.push(database.issue);

  if (!isLiteralLoopbackOrigin(config.ai.baseUrl)) {
    issues.push(
      'the AI service must be a literal loopback http origin, with no credentials, path, query or fragment: the foundation is a local fixture',
    );
  }

  // A caller's client could name any database, and the foundation writes through the connection its
  // own validated DSN determines, so the two cannot be combined.
  if (input.injectedPrisma === true) {
    issues.push(
      'an injected Prisma client cannot be combined with the foundation: the validated local DSN must determine the connection',
    );
  }

  if (issues.length > 0) throw new ConversationsFoundationError(issues);
}

/**
 * Prove the configured connection really answers before the composition's first ordinary write.
 *
 * Configuration can say "loopback PostgreSQL" without there being a database there, and the
 * composition's very next call writes a company row. One read-only probe stands in front of that
 * write; it reads nothing and records nothing.
 */
export async function probeConversationDatabase(prisma: PrismaClient): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    throw new ConversationsFoundationError([
      'the configured PostgreSQL connection did not answer its readiness probe: no ordinary write was attempted',
    ]);
  }
}

export interface ConversationFoundationInput {
  /** The composition's validated configuration: the company, booking and verification values. */
  readonly config: ConciergeConfig;
  /** The explicit programmatic fixture option that opted this foundation in. */
  readonly conversations: ConversationFixtureConfig;
  /** The composition's own store: the intake, first-case-bind and read transactions. */
  readonly store: ConciergeStore;
  /** The composition's own client: the credential and conversation rows of this deployment. */
  readonly prisma: PrismaClient;
  /** The platform content gate every admitted submission is decided through. */
  readonly contentGate: WebContentGate;
  /** The composition's Guardrails fingerprint key, as the intake witness key. */
  readonly witnessKey: GuardFingerprintKey;
  /** The composition's real resource directory: the fixture booking, its owner and its contact. */
  readonly resources: ResourceDirectoryPort;
  /** The existing advisory lock of one conversation, keyed by company and private address. */
  readonly withChatSession: ConversationSessionLock;
  /** The composition's injected clock: no service below reads an instant from a caller. */
  readonly clock: { now(): string };
  /**
   * The explicit lifecycle fixture, or absent.
   *
   * It carries the fixture-only provider port and the composition's own guarded publication. Without
   * it this foundation is exactly the preparation-only one, and nothing contacts a provider.
   */
  readonly issuanceFixture?: {
    readonly connector: FixtureIssuanceConnector;
    readonly publication: IssuancePromptPublication;
    /**
     * The trusted fixture-only acceptance seam, or absent.
     *
     * A local fixture acceptance run supplies it to stop one dedicated process between the provider's
     * durable acceptance and the transaction that would activate it. It is passed straight through to
     * the lifecycle, the composition supplies it only from its own explicit option, and an absent one
     * leaves the pass exactly as it was.
     */
    readonly afterAcceptanceCommitted?: (intent: IssuanceIntent) => Promise<void>;
  } | null;
  /**
   * The explicit attached-case read fixture, or absent.
   *
   * It carries the read's own 32-byte cursor key; the projection is the composition's content gate and
   * the company's active revision. Without it the foundation is exactly the read it was: pre-case
   * answers only, and a conversation whose case is attached stops at `requires_case_authorization`.
   */
  readonly attachedRead?:
    | {
        readonly cursorKey: Uint8Array;
        /** The current-revision re-check of one projected message: `reviewMaterialized`, wired by name. */
        readonly projection: TranscriptProjectionPort;
      }
    | null;
  /**
   * The explicit proof-check fixture, or absent.
   *
   * It is only meaningful beside the issuance fixture it belongs to — one provider owns both the
   * accepted issue and the verdict of the slot reserved for it — and it carries the trusted local
   * answer the fixture connector compares in constant time. The composition supplies the connector;
   * this option supplies nothing that can widen authority.
   */
  readonly proofFixture?:
    | {
        readonly connector: FixtureProofConnector;
        /**
         * The trusted fixture-only seams, or absent.
         *
         * A fixture acceptance run supplies them to stop one dedicated process after a counted slot
         * committed and after a provider answer exists. An ordinary composition never does.
         */
        readonly seams?: ConversationProofSeams;
      }
    | null;
  /**
   * The explicit held-turn reply fixture, or absent.
   *
   * It is the one seam that lets the proof path's continuation pass actually run a held turn: the local
   * model port, the composition's guarded transcript writer, the current-revision re-check of stored text
   * and the trusted directory the case authority is decided against. It is only meaningful beside the
   * proof fixture — a continuation exists only once a challenge can be settled — and absent means every
   * candidate stays `queued` exactly as it did before this option existed.
   */
  readonly heldReply?: {
    readonly model: HeldReplyModelPort;
    readonly publication: TranscriptPublication;
    readonly projection: TranscriptProjectionPort;
  } | null;
  /**
   * The read-only appointment port the held turn and an ordinary follow-up share, or absent.
   *
   * It is the *same* port for both paths, so the two cannot answer one appointment differently. It carries
   * no write, no quote and no second method, and it is handed only the scope a turn's own case authority
   * proved. Absent, a status answer truthfully says the details cannot be confirmed and nothing infers a
   * schedule. Nothing it returns is added to the model's view: the model answers with a closed kind and the
   * app renders the sentence from this port's own outcome.
   */
  readonly bookingFacts?: BookingFactPort | null;
}

/**
 * Compose the foundation from this composition's real dependencies.
 *
 * Every value that decides authority comes from the deployment, not from a request: the company and
 * endpoint are the authenticated tuple of the running process, the booking and verification window
 * are the configured ones, and the intake witness is keyed by the same synthetic Guardrails key the
 * content gate uses, with the same configured synthetic proof excluded.
 */
export function createConversationFoundation(
  input: ConversationFoundationInput,
): ConversationFoundation {
  // Repeated here so this constructor cannot build a foundation for another company even if a
  // caller skipped the boot gate that runs before the first write.
  assertConversationsFoundationIsLocal({
    config: input.config,
    conversations: input.conversations,
  });

  const now = () => new Date(input.clock.now());
  const store = new PrismaConversationStore(input.prisma);
  const authenticator = new ConversationAuthenticator({
    store,
    credentialKeys: input.conversations.credentialKeys,
    subjectKeys: input.conversations.subjectKeys,
    companyId: input.conversations.companyId,
    endpoint: input.conversations.endpoint,
    now,
  });
  // The bind is the first-case seam the work processor drains into, so it is composed once and
  // shared by the two services rather than built a second time behind the processor.
  const caseBind = new ConversationCaseBindService({
    store: input.store,
    contentGate: input.contentGate,
    withChatSession: input.withChatSession,
    booking: { bookingId: input.config.booking.bookingId },
    verificationTtlSeconds: input.config.verification.ttlSeconds,
    now,
  });

  // The prepared issuance stage holds no provider: the fixed local connector id is recorded for a
  // later stage that would call it, and the contact reference is keyed in its own domain.
  const issuance = new ConversationIssuanceService({
    resources: input.resources,
    bookingId: input.config.booking.bookingId,
    attemptLimit: input.config.verification.attemptLimit,
    lifetimeSeconds: input.config.verification.ttlSeconds,
    contactKey: input.witnessKey,
    // One logical provider identity, whatever transport is behind it in this composition: the durable
    // fixture port advertises exactly the id a prepared intent already records, so the stored metadata
    // of an earlier preparation stands and the lifecycle fences its claim against that stored value.
    connectorId: LOCAL_VERIFICATION_CONNECTOR_ID,
    now,
  });

  // The held-turn reply seam, or nothing: the same facts answer both the proof path's held turn and an
  // ordinary follow-up turn, so it is built once and handed to both — including the one read-only
  // appointment port, so neither path can answer the same appointment differently.
  const heldReplySeam =
    input.heldReply === undefined || input.heldReply === null
      ? null
      : {
          model: input.heldReply.model,
          publication: input.heldReply.publication,
          projection: input.heldReply.projection,
          directory: input.resources,
          bookingFacts: input.bookingFacts ?? null,
        };

  // The proof path is its own opt-in, and it is composed last because it depends on the issuance
  // service and the lifecycle's own prepared work: without the explicit fixture it does not exist.
  const proof =
    input.proofFixture === undefined || input.proofFixture === null
      ? null
      : new ConversationProofService({
          store: input.store,
          authenticator,
          issuance,
          withChatSession: input.withChatSession,
          connector: input.proofFixture.connector,
          companyId: input.conversations.companyId,
          endpoint: input.conversations.endpoint,
          // The held-turn reply is the proof path's own optional seam: absent, the continuation pass
          // authorizes a candidate and leaves it queued; present, it publishes the reply the completion
          // earned. The directory is the composition's real one, never a caller's.
          heldReply: heldReplySeam,
          now,
          ...(input.proofFixture.seams === undefined ? {} : input.proofFixture.seams),
        });

  return {
    authenticator,
    start: new ConversationStartService({
      store,
      authenticator,
      retryLimit: input.conversations.startRetryLimit,
      now,
    }),
    send: new ConversationSendService({
      store: input.store,
      authenticator,
      contentGate: input.contentGate,
      witnessKey: input.witnessKey,
      configuredProofs: [input.config.verification.code],
      withChatSession: input.withChatSession,
      // A new message of an attached case is new work for the worker, and the worker answers it only
      // on the case's current proof. The intake proves the same thing before it writes the admission,
      // and it can only do so with a directory: the one the follow-up seam is proved against. Without
      // that seam nothing would answer such a turn, so nothing is refused for it either.
      caseDirectory: heldReplySeam === null ? null : input.resources,
      now,
    }),
    caseBind,
    read: new ConversationReadService({
      store: input.store,
      authenticator,
      now,
      // The attached-case read is its own opt-in: absent means a case-attached conversation keeps the
      // `requires_case_authorization` stop, with no cursor, no projection and no directory read.
      attached:
        input.attachedRead === undefined || input.attachedRead === null
          ? null
          : {
              directory: input.resources,
              cursorKey: input.attachedRead.cursorKey,
              projection: input.attachedRead.projection,
            },
    }),
    // The handoff request shares the read's opt-in and its directory: absent them there is no case
    // authority to prove a request against, so the composition holds `null` and nothing can queue one.
    handoff:
      input.attachedRead === undefined || input.attachedRead === null
        ? null
        : new ConversationHandoffService({
            store: input.store,
            authenticator,
            directory: input.resources,
            now,
          }),
    issuance,
    // The retention pass shares the composition's store, clock and existing session lock, and it is
    // composed whether or not any other stage is: disposal and retirement are the app's own physical
    // obligation, not a fixture option.
    retention: new ConversationRetentionService({
      store: input.store,
      withChatSession: input.withChatSession,
      companyId: input.conversations.companyId,
      endpoint: input.conversations.endpoint,
      now,
    }),
    work: new ConversationWorkProcessor({
      store: input.store,
      caseBind,
      issuance,
      withChatSession: input.withChatSession,
      // The configured tuple of this composition: the scan filters on both and every candidate's
      // locked re-read is judged against the same pair.
      companyId: input.conversations.companyId,
      endpoint: input.conversations.endpoint,
      // A subsequent message of an already-proved case is answered by the same explicit seam, extended
      // with the content gate whose ledger records the inbound's attachment. Absent it, such a turn is
      // left exactly as it stands instead of being answered by a placeholder.
      followUp:
        heldReplySeam === null ? null : { ...heldReplySeam, gate: input.contentGate },
      now,
    }),
    // The lifecycle is its own opt-in: the provider port and the guarded publication come from the
    // composition, and an absent option composes nothing that could contact a provider.
    lifecycle:
      input.issuanceFixture === undefined || input.issuanceFixture === null
        ? null
        : new ConversationIssuanceLifecycle({
            store: input.store,
            issuance,
            connector: input.issuanceFixture.connector,
            publication: input.issuanceFixture.publication,
            withChatSession: input.withChatSession,
            companyId: input.conversations.companyId,
            endpoint: input.conversations.endpoint,
            now,
            // The trusted acceptance seam, when a fixture acceptance run supplied one: the composition
            // never does, so an ordinary composition issues and activates with no way to stop between.
            ...(input.issuanceFixture.afterAcceptanceCommitted === undefined
              ? {}
              : { afterAcceptanceCommitted: input.issuanceFixture.afterAcceptanceCommitted }),
          }),
    // The proof path is the composition's own opt-in, and it is exposed as data: a composition that
    // did not ask for the fixture holds `null` here and nothing can settle a challenge.
    proof,
  };
}

/**
 * True for a literal loopback *origin*: `http`/`https`, a loopback host, and nothing after it.
 *
 * The AI service is addressed by an origin, so a configured value carrying credentials, a path, a
 * query or a fragment is not the address the client would call and is refused rather than
 * normalised into one. The host list is the configuration's own, so this cannot drift from the
 * loopback rule the rest of the composition validates against.
 */
function isLiteralLoopbackOrigin(value: string): boolean {
  if (!isLoopbackUrl(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  return url.pathname === '/' && url.search === '' && url.hash === '';
}
