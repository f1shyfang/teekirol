import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { createConciergeComposition } from './concierge/composition.js';
import {
  ConciergeConfigError,
  loadConciergeConfig,
  readConciergeMode,
} from './concierge/config.js';
import { ConciergeModule } from './concierge/module.js';
import { readConversationsApiGate } from './conversations/readiness.js';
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
 * One thing is refused before either mode runs: `CONCIERGE_CONVERSATIONS_API_ENABLED`. This
 * checkpoint composes the Conversations services but mounts no route of that surface, so a request
 * to enable the API exits nonzero instead of opening a listener over a half-built one.
 */
async function bootstrap(): Promise<void> {
  // First, before anything is composed or bound: this process owns no Conversations HTTP surface.
  const conversationsApi = readConversationsApiGate();
  if (conversationsApi.kind === 'refused') {
    console.error(conversationsApi.diagnostic);
    process.exitCode = 1;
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
