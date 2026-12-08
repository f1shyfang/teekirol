import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  type ChannelAddress,
  type InboundMessage,
  type OutboundMessage,
  inboundMessageSchema,
  outboundMessageSchema,
} from '@teekirol/shared-types';

/**
 * Reads the fixtures published by `@teekirol/shared-types` instead of restating them, so
 * the channel tests exercise the same documents the contract package verifies. A fixture
 * that stops satisfying the published schema fails here too.
 */

function findRepositoryRoot(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 10; depth += 1) {
    if (existsSync(resolve(directory, 'packages', 'shared-types', 'fixtures', 'v1', 'manifest.json'))) {
      return directory;
    }
    directory = dirname(directory);
  }
  throw new Error(`could not find the repository root above ${__dirname}`);
}

export const REPOSITORY_ROOT = findRepositoryRoot();
export const SHARED_FIXTURE_DIR = resolve(REPOSITORY_ROOT, 'packages', 'shared-types', 'fixtures', 'v1');

export function loadContractFixture(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(SHARED_FIXTURE_DIR, relativePath), 'utf8')) as Record<string, unknown>;
}

function reject(label: string, issues: readonly { path: (string | number)[]; message: string }[]): never {
  throw new Error(
    `${label} does not satisfy the shared contract: ${issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')}`,
  );
}

/** A valid inbound message document from the shared fixtures. */
export function loadInboundFixture(relativePath: string): InboundMessage {
  const parsed = inboundMessageSchema.safeParse(loadContractFixture(relativePath));
  if (!parsed.success) reject(relativePath, parsed.error.issues);
  return parsed.data;
}

/** A valid outbound message document from the shared fixtures. */
export function loadOutboundFixture(relativePath: string): OutboundMessage {
  const parsed = outboundMessageSchema.safeParse(loadContractFixture(relativePath));
  if (!parsed.success) reject(relativePath, parsed.error.issues);
  return parsed.data;
}

/** Re-address a fixture reply, keeping everything else contract-valid. */
export function replyTo(outbound: OutboundMessage, to: ChannelAddress): OutboundMessage {
  return { ...outbound, to };
}
