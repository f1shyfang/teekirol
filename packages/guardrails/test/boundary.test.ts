import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  SERVICE_BOUNDARY_HEADERS,
  SERVICE_BOUNDARY_KEY_DOMAIN,
  SERVICE_BOUNDARY_MAX_SKEW_SECONDS,
  SERVICE_BOUNDARY_MESSAGE_DOMAIN,
  deriveServiceBoundaryKey,
  serviceBoundaryHeaders,
  serviceBoundaryMessage,
  serviceBoundarySignature,
  serviceBoundaryStage,
  type ServiceBoundaryMessageInput,
  type ServiceBoundaryStage,
} from '../src/boundary.js';
import { utf16Length } from '../src/limits.js';

/**
 * Cross-language parity for the conversation-service boundary.
 *
 * `apps/ai-service/app/boundary.py` signs and screens the same requests. If the two runtimes
 * disagree about one byte of the signed message, one of them will refuse every call the other
 * makes — or, worse, accept a call that was bound to different content. The fixture holds the
 * expected values, and both test suites assert the same file.
 */

interface Fixture {
  readonly contractVersion: number;
  readonly maxBodyCodeUnits: number;
  readonly maxClockSkewSeconds: number;
  readonly keyDomain: string;
  readonly messageDomain: string;
  readonly secret: string;
  readonly signatures: readonly {
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly companyId: string;
    readonly requestId: string;
    readonly stage: string;
    readonly issuedAt: string;
    readonly body: string;
    readonly signature: string;
  }[];
  readonly codeUnits: readonly {
    readonly name: string;
    readonly text?: string;
    readonly repeat?: { readonly text: string; readonly count: number };
    readonly units: number;
  }[];
}

/** The repository root, found by walking up to the package that holds the shared fixtures. */
function repositoryRoot(): string {
  let directory = __dirname;
  for (let step = 0; step < 8; step += 1) {
    if (existsSync(join(directory, 'packages', 'shared-types', 'fixtures'))) return directory;
    directory = join(directory, '..');
  }
  throw new Error('the shared fixtures package could not be located');
}
const fixture = JSON.parse(
  readFileSync(
    join(repositoryRoot(), 'packages', 'shared-types', 'fixtures', 'boundary', 'v1', 'boundary-cases.json'),
    'utf8',
  ),
) as Fixture;

function textOf(entry: { text?: string; repeat?: { text: string; count: number } }): string {
  if (entry.repeat !== undefined) return entry.repeat.text.repeat(entry.repeat.count);
  return entry.text ?? '';
}

test('the boundary fixture uses the constants this build implements', () => {
  assert.equal(fixture.keyDomain, SERVICE_BOUNDARY_KEY_DOMAIN);
  assert.equal(fixture.messageDomain, SERVICE_BOUNDARY_MESSAGE_DOMAIN);
  assert.equal(fixture.maxClockSkewSeconds, SERVICE_BOUNDARY_MAX_SKEW_SECONDS);
  assert.equal(fixture.maxBodyCodeUnits, 8_000);
});

test('every fixture signature matches the JavaScript implementation', () => {
  const key = deriveServiceBoundaryKey(fixture.secret);
  for (const entry of fixture.signatures) {
    assert.equal(
      serviceBoundarySignature(key, {
        method: entry.method,
        path: entry.path,
        companyId: entry.companyId,
        requestId: entry.requestId,
        stage: entry.stage as ServiceBoundaryStage,
        issuedAt: entry.issuedAt,
        body: entry.body,
      }),
      entry.signature,
      entry.name,
    );
  }
});

test('the signed message covers method, path, tenant and the exact bytes', () => {
  const base: ServiceBoundaryMessageInput = {
    method: 'POST',
    path: '/v1/turns',
    companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
    requestId: '11111111-2222-4333-8444-555555555555',
    stage: 'turn',
    issuedAt: '2026-03-04T02:16:00.000Z',
    body: '{"text":"Move it to Friday at 10am."}',
  };
  const key = deriveServiceBoundaryKey(fixture.secret);
  const signed = serviceBoundarySignature(key, base);
  const variants = [
    { ...base, method: 'GET' },
    { ...base, path: '/v1/turns/1/results' },
    { ...base, companyId: '5f3d2c1b-0a99-4b88-8776-655443322110' },
    // Rewriting the request id or the stage of a captured envelope changes the signature,
    // so a header cannot be swapped under bytes that were signed without it.
    { ...base, requestId: '99999999-8888-4777-8666-555555555555' },
    { ...base, stage: 'results' as ServiceBoundaryStage },
    { ...base, issuedAt: '2026-03-04T02:16:01.000Z' },
    { ...base, body: '{"text":"Move it to Friday at 11am."}' },
  ];
  for (const variant of variants) {
    assert.notEqual(serviceBoundarySignature(key, variant), signed);
  }
  // The tenant is compared case-insensitively, so a caller cannot change the signature by
  // changing the case of a UUID it already knows.
  assert.equal(
    serviceBoundarySignature(key, { ...base, companyId: base.companyId.toUpperCase() }),
    signed,
  );
});

test('the header set names the tenant, the instant and the signature only', () => {
  const headers = serviceBoundaryHeaders({
    secret: fixture.secret,
    method: 'POST',
    path: '/v1/turns',
    companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
    body: '{}',
    issuedAt: '2026-03-04T02:16:00.000Z',
    requestId: '11111111-2222-4333-8444-555555555555',
  });
  assert.deepEqual(Object.keys(headers).sort(), [
    SERVICE_BOUNDARY_HEADERS.company,
    SERVICE_BOUNDARY_HEADERS.issuedAt,
    SERVICE_BOUNDARY_HEADERS.requestId,
    SERVICE_BOUNDARY_HEADERS.signature,
  ]);
  assert.match(headers[SERVICE_BOUNDARY_HEADERS.signature] ?? '', /^v1=[0-9a-f]{64}$/);
  // The secret itself is never part of what crosses the boundary.
  assert.equal(JSON.stringify(headers).includes(fixture.secret), false);
});

test('a short secret is refused before it can sign anything', () => {
  assert.throws(() => deriveServiceBoundaryKey('too-short'), /at least 16 characters/);
});

test('the signed message is the documented eight-line canonical form', () => {
  const entry = fixture.signatures[0];
  assert.ok(entry);
  const message = serviceBoundaryMessage({
    method: entry.method,
    path: entry.path,
    companyId: entry.companyId,
    requestId: entry.requestId,
    stage: entry.stage as ServiceBoundaryStage,
    issuedAt: entry.issuedAt,
    body: entry.body,
  });
  const lines = message.split('\n');
  assert.equal(lines.length, 8);
  assert.equal(lines[0], SERVICE_BOUNDARY_MESSAGE_DOMAIN);
  assert.equal(lines[1], 'POST');
  assert.equal(lines[2], '/v1/turns');
  assert.equal(lines[3], entry.companyId.toLowerCase());
  assert.equal(lines[4], entry.requestId.toLowerCase());
  assert.equal(lines[5], entry.stage);
  assert.equal(lines[6], entry.issuedAt);
  assert.match(lines[7] ?? '', /^[0-9a-f]{64}$/);
});

test('the stage derived for a route matches the stage the service expects', () => {
  assert.equal(serviceBoundaryStage('POST', '/v1/turns'), 'turn');
  assert.equal(serviceBoundaryStage('POST', '/v1/turns/6b6a/results'), 'results');
  assert.equal(serviceBoundaryStage('GET', '/v1/turns/6b6a'), 'turn_read');
  assert.equal(serviceBoundaryStage('GET', '/v1/turns/6b6a/results'), 'results_read');
  assert.equal(serviceBoundaryStage('POST', '/v1/held-replies'), 'held_reply');
  // The fixture's readiness read shares the held-reply stage without sharing its method or path.
  assert.equal(serviceBoundaryStage('GET', '/v1/held-replies/readiness'), 'held_reply');
  assert.equal(serviceBoundaryStage('GET', '/v1/held-replies'), null);
  assert.equal(serviceBoundaryStage('POST', '/v1/contracts'), null);
  // The header set signs the request id it sends, so the two cannot disagree.
  const headers = serviceBoundaryHeaders({
    secret: fixture.secret,
    method: 'POST',
    path: '/v1/turns',
    companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
    body: '{}',
    issuedAt: '2026-03-04T02:16:00.000Z',
    requestId: '11111111-2222-4333-8444-555555555555',
  });
  assert.equal(headers[SERVICE_BOUNDARY_HEADERS.requestId], '11111111-2222-4333-8444-555555555555');
  assert.equal(
    headers[SERVICE_BOUNDARY_HEADERS.signature],
    serviceBoundarySignature(deriveServiceBoundaryKey(fixture.secret), {
      method: 'POST',
      path: '/v1/turns',
      companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
      requestId: '11111111-2222-4333-8444-555555555555',
      stage: 'turn',
      issuedAt: '2026-03-04T02:16:00.000Z',
      body: '{}',
    }),
  );
});

test('UTF-16 code units agree with the shared boundary cases', () => {
  for (const entry of fixture.codeUnits) {
    assert.equal(utf16Length(textOf(entry)), entry.units, entry.name);
  }
});
