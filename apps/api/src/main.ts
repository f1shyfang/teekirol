import 'reflect-metadata';

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { createConciergeComposition } from './concierge/composition.js';
import {
  ConciergeConfigError,
  loadConciergeConfig,
  readConciergeMode,
} from './concierge/config.js';
import type { ConciergeComposition } from './concierge/composition.js';
import { ConciergeModule } from './concierge/module.js';
import { loadConversationFixtureConfig } from './conversations/config.js';
import { loadConversationsHttpFixtureConfig } from './conversations/fixture-http-config.js';
import { ConversationWirePolicy } from './conversations/http/wire-policy.js';
import { createConversationsRawBodyMiddleware } from './conversations/http/raw-body.js';
import {
  assertConversationsHttpFixtureConfig,
  probeConversationsHttpMount,
  readConversationsApiGate,
} from './conversations/readiness.js';
import { createMerchantCallbackRawBodyMiddleware } from './coordination/merchant-callback-raw-body.js';
import { HealthModule } from './health.js';

/**
 * API entry point.
 *
 * Two startup modes, and the pilot is never entered by accident:
 *
 * - `CONCIERGE_MODE` absent: the baseline application, `GET /health` only, on the starter's
 *   own `PORT` behaviour. Nothing is configured, so nothing is composed and no database or
 *   AI client is created. This is what keeps a plain `pnpm start` working.
 * - `CONCIERGE_MODE=fixture`: the concierge pilot. It refuses to start unless its
 *   configuration is deliberate and complete: a company, a database, a verification answer
 *   and an operator token. An unsupported mode fails closed at boot rather than silently
 *   falling back to a simulator.
 *
 * In pilot mode the listener binds to loopback by default. The pilot is a local process and
 * the AI service it calls is loopback too; `CONCIERGE_HOST` exists only for a deliberate
 * override.
 *
 * One variable decides whether a third application exists at all: `CONCIERGE_CONVERSATIONS_API_ENABLED`.
 * Absent, empty, `false` or `0` leaves both applications above exactly as they were — no Conversations
 * registration, no pre-parser adapter, no v1 route. `true` or `1` selects the enabled local fixture:
 * the ordinary pilot plus the Conversations HTTP surface, and nothing else. A value no reader could
 * interpret is refused before any client or listener exists.
 *
 * The enabled fixture proves itself before it mounts a route: its configuration is validated from the
 * existing loaders (including the explicit offline provisioning manifest) before anything is
 * composed, its composed services are verified, its application database carries the migration the
 * surface spends against, its provider ledger carries all four of its tables, Guardrails answers a
 * positive revision in force, one kid of the manifest is already a live credential for the manifest's
 * exact principal with the scope union the routes need, and the loopback deterministic assistant
 * answers with the signed binding and its held-reply fixture opted in. Only then is the controller
 * registered and the pre-parser adapter put in front of Nest's JSON parser.
 *
 * Boot, refusals and shutdown on that path stay bounded: a failure prints one fixed sentence naming
 * the stage and nothing else — no URL, DSN, key, statement, row or manifest field — and every client
 * this process opened is closed before it exits.
 */
async function bootstrap(): Promise<void> {
  // First, before anything is composed or bound: which of the two applications this process is.
  const conversationsApi = readConversationsApiGate();
  if (conversationsApi.kind === 'refused') {
    console.error(conversationsApi.diagnostic);
    process.exitCode = 1;
    return;
  }
  if (conversationsApi.kind === 'enabled') {
    await startEnabledConversationsFixture();
    return;
  }

  if (readConciergeMode() === null) {
    await startBaseline();
    return;
  }

  let config;
  try {
    config = loadConciergeConfig();
  } catch (error) {
    if (error instanceof ConciergeConfigError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const composition = await createConciergeComposition({ config });
  const app = await NestFactory.create(ConciergeModule.register(composition), {
    logger: ['error', 'warn', 'log'],
    // The fixture merchant callback is signed over the bytes it received, so the raw body has
    // to survive the JSON parser. It is only read by the callback route.
    rawBody: true,
  });

  // The callback route reads its own bytes: it is the one route whose body is a signature
  // input rather than JSON, and the JSON parser both refuses a signed body it cannot decode
  // and leaves a callback without a JSON content type empty. Registered before the first
  // `listen`, so it runs ahead of the parsers Nest installs while initialising; every other
  // route keeps them. Only the configured fixture application has this route at all.
  const coordination = composition.coordination;
  if (coordination !== null && coordination.callback !== null) {
    app.use(
      createMerchantCallbackRawBodyMiddleware({ maxBytes: config.team.fixture?.callbackMaxBytes }),
    );
  }

  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 3001);
  const host = config.listenerHost;
  await app.listen(port, host);

  const address = host.includes(':') ? `[${host}]` : host;
  console.log(
    `concierge api: listening on http://${address}:${port} (company ${config.companyId}, mode ${config.mode}, booking simulator ${config.files.bookingFixture})`,
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`concierge api: ${signal} received, shutting down`);
    await app.close();
    await composition.stop();
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

/**
 * The fixed sentences the enabled path may print.
 *
 * Root startup on the two legacy applications prints what it always printed; only this path is held
 * to a closed vocabulary, so a failure here can never carry a URL, a DSN, a key, a statement, a row
 * or a manifest field into a console or a log collector.
 */
const ENABLED_BOOT_DIAGNOSTICS = {
  mode: 'conversations api: the enabled surface is a local fixture only: CONCIERGE_MODE must be "fixture". Nothing was composed and no listener was opened.',
  config: 'conversations api: the enabled fixture configuration was refused. Nothing was composed and no listener was opened.',
  compose: 'conversations api: the enabled fixture composition was refused. No client was left open and no listener was opened.',
  readiness: 'conversations api: the mount readiness checks did not pass. No route was registered and no listener was opened.',
  mount: 'conversations api: the mounted surface could not be started. The listener, the composition and every client it opened were closed again.',
} as const;

/**
 * The enabled local fixture: the ordinary pilot composition plus the Conversations HTTP surface.
 *
 * Nothing is mounted until the configuration, the composition and the readiness reads have all
 * answered. Each stage answers with one fixed sentence, closes what it opened and exits nonzero, so
 * a refused boot leaves no listener, no client and no half-registered route behind it. The provider
 * ledger and handle key are the one provider's two options, the attached read carries only its own
 * cursor key, and the held reply names this composition's own company for the signed loopback
 * assistant — no address, key or token is chosen here.
 */
async function startEnabledConversationsFixture(): Promise<void> {
  const refuse = (diagnostic: string): void => {
    console.error(diagnostic);
    process.exitCode = 1;
  };

  if (readConciergeMode() === null) {
    refuse(ENABLED_BOOT_DIAGNOSTICS.mode);
    return;
  }

  let config;
  let conversations;
  let http;
  try {
    config = loadConciergeConfig();
    // The existing fixture loader: posture, company, endpoint, ceiling, both keyrings and the
    // explicit offline provisioning manifest. Nothing below re-reads those variables.
    conversations = loadConversationFixtureConfig();
    http = loadConversationsHttpFixtureConfig();
    // Pure configuration, decided before a pool, a client or a route exists.
    assertConversationsHttpFixtureConfig({ config, conversations, http });
  } catch {
    refuse(ENABLED_BOOT_DIAGNOSTICS.config);
    return;
  }

  // One provider owns the accepted issue and the verdict of its slot, so both stages name the same
  // ledger and the same handle key.
  const provider = { ledgerDsn: http.ledgerDsn, handleKey: http.handleKey };

  let composition: ConciergeComposition;
  try {
    composition = await createConciergeComposition({
      config,
      conversations,
      conversationsIssuance: provider,
      conversationsProof: provider,
      conversationsAttachedRead: { cursorKey: http.cursorKey },
      conversationsHeldReply: { assistant: { companyId: conversations.companyId } },
      // Boot output is bounded to the lines this file owns.
      log: () => {},
    });
  } catch {
    refuse(ENABLED_BOOT_DIAGNOSTICS.compose);
    return;
  }

  const foundation = composition.conversations;
  if (foundation === null) {
    await composition.stop().catch(() => undefined);
    refuse(ENABLED_BOOT_DIAGNOSTICS.compose);
    return;
  }

  let ready;
  try {
    ready = await probeConversationsHttpMount({
      config,
      conversations,
      http,
      foundation,
      activeRevision: (companyId) => composition.guardrails.settings.activeRevision(companyId),
    });
  } catch {
    await composition.stop().catch(() => undefined);
    refuse(ENABLED_BOOT_DIAGNOSTICS.readiness);
    return;
  }

  let app: INestApplication | null = null;
  try {
    app = await NestFactory.create(
      ConciergeModule.register(composition, {
        conversationsHttp: {
          policy: new ConversationWirePolicy({
            foundation,
            store: composition.store,
            contentGate: composition.contentGate,
          }),
        },
      }),
      {
        // A framework failure on this path is answered by the closed sentences above, never by an
        // aborted process or by a framework stack: `abortOnError` stays off and Nest logs nothing.
        abortOnError: false,
        logger: false,
        // The fixture merchant callback is signed over the bytes it received, so the raw body has
        // to survive the JSON parser. It is still only read by the callback route.
        rawBody: true,
      },
    );

    // The v1 adapter reads the entity itself, so it is registered before the first `listen` — which
    // is what runs Nest's `init` and installs the JSON parser. It scopes itself to the v1 base path:
    // every other route keeps the parser it had, and the fixture merchant callback keeps its own
    // adapter below.
    app.use(createConversationsRawBodyMiddleware());

    const coordination = composition.coordination;
    if (coordination !== null && coordination.callback !== null) {
      app.use(
        createMerchantCallbackRawBodyMiddleware({ maxBytes: config.team.fixture?.callbackMaxBytes }),
      );
    }

    const port = Number(process.env.PORT ?? 3001);
    // A literal address, never a name: the listener this fixture opens is the one the readiness
    // stage proved, and `localhost` is resolved here rather than by whatever resolver is configured.
    const host = literalLoopbackHost(config.listenerHost);
    await app.listen(port, host);

    const address = host.includes(':') ? `[${host}]` : host;
    console.log(
      `conversations api: listening on http://${address}:${port} (enabled local fixture, company ${config.companyId}, guardrails revision ${ready.guardrailsRevision})`,
    );
  } catch {
    await app?.close().catch(() => undefined);
    await composition.stop().catch(() => undefined);
    refuse(ENABLED_BOOT_DIAGNOSTICS.mount);
    return;
  }

  // One shutdown path for this process: the listener first, then the composition — which fences the
  // maintenance pass and stops its background timer before any pool closes. `once` per signal and
  // the composition's own guard keep a second signal from starting it again.
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`conversations api: ${signal} received, shutting down`);
    await app?.close().catch(() => undefined);
    await composition.stop().catch(() => undefined);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

/**
 * The literal loopback address to bind.
 *
 * `localhost` is a name whose resolution this process does not control, and an enabled fixture
 * listener is only loopback if the address it binds is: the name is mapped to the literal address it
 * stands for and every other value is passed through exactly as configured.
 */
function literalLoopbackHost(host: string): string {
  return host === 'localhost' ? '127.0.0.1' : host;
}

/**
 * The starter's application, unchanged: `GET /health` and the same `PORT` fallback.
 *
 * It is a separate module rather than a degraded pilot so a boot without configuration
 * cannot reach the case store, the connectors or the AI service.
 */
async function startBaseline(): Promise<void> {
  const app = await NestFactory.create(HealthModule);
  await app.listen(process.env.PORT ?? 3001);
  console.log(
    `api: listening on port ${process.env.PORT ?? 3001} (concierge pilot disabled: CONCIERGE_MODE is not set)`,
  );
}

void bootstrap();
