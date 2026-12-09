import { readdirSync } from 'node:fs';

import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import {
  actionProposalSchema,
  approvalSchema,
  auditEventSchema,
  authenticatedActorSchema,
  caseSchema,
  caseSnapshotSchema,
  confirmationSchema,
  connectorRequestSchema,
  connectorResponseSchema,
  handoffSchema,
  inboundMessageBatchSchema,
  inboundMessageSchema,
  operationSchema,
  outboundMessageSchema,
  outreachConsentSchema,
  outreachDeliverySchema,
  outreachEvidenceSchema,
  outreachPublicationSchema,
  policyDecisionSchema,
  verificationSchema,
} from '../src/index.js';
import { FIXTURE_DIR, SCHEMA_DIR, fixtures, loadFixture } from './support/fixtures.js';
import { SchemaRegistry } from './support/schema-validator.js';
import { runChecks } from './support/semantic-checks.js';

/**
 * Fixture verification for the TypeScript runtime.
 *
 * Each fixture is checked three ways: against the published JSON Schema, against the
 * zod schemas consumers use, and against the cross-field rules. The zod and JSON Schema
 * verdicts must agree, which is what stops the two hand-maintained definitions drifting
 * apart. `tools/verify_fixtures.py` runs the same manifest in the Python runtime.
 */

const registry = new SchemaRegistry(SCHEMA_DIR);

const zodSchemas: Record<string, z.ZodTypeAny> = {
  actor: authenticatedActorSchema,
  'action-proposal': actionProposalSchema,
  approval: approvalSchema,
  'audit-event': auditEventSchema,
  case: caseSchema,
  'case-snapshot': caseSnapshotSchema,
  confirmation: confirmationSchema,
  'connector-request': connectorRequestSchema,
  'connector-response': connectorResponseSchema,
  handoff: handoffSchema,
  'inbound-message': inboundMessageSchema,
  'inbound-message-batch': inboundMessageBatchSchema,
  operation: operationSchema,
  'outbound-message': outboundMessageSchema,
  'outreach-consent': outreachConsentSchema,
  'outreach-delivery': outreachDeliverySchema,
  'outreach-evidence': outreachEvidenceSchema,
  'outreach-publication': outreachPublicationSchema,
  'policy-decision': policyDecisionSchema,
  verification: verificationSchema,
};

const publishedSchemas = readdirSync(SCHEMA_DIR)
  .filter((file) => file.endsWith('.schema.json') && file !== 'common.schema.json')
  .map((file) => file.replace('.schema.json', ''))
  .sort();

test('every published schema has a zod schema and at least one fixture', () => {
  const manifest = fixtures();
  for (const name of publishedSchemas) {
    assert.ok(zodSchemas[name], `no zod schema is registered for ${name}`);
    assert.ok(
      manifest.some((entry) => entry.schema === name),
      `no fixture exercises the ${name} schema`,
    );
  }
  for (const name of Object.keys(zodSchemas)) {
    assert.ok(publishedSchemas.includes(name), `${name} has a zod schema but no published schema`);
  }
});

test('zod property names and required fields match the published schemas', () => {
  for (const [name, zodSchema] of Object.entries(zodSchemas)) {
    const schema = registry.load(name);
    const properties = Object.keys((schema.properties ?? {}) as Record<string, unknown>).sort();
    const required = ((schema.required ?? []) as string[]).slice().sort();
    const shape = (zodSchema as z.ZodObject<z.ZodRawShape>).shape;
    const shapeKeys = Object.keys(shape).sort();
    assert.deepEqual(shapeKeys, properties, `${name}: property names differ`);
    const requiredInZod = shapeKeys.filter((key) => !(shape[key] as z.ZodTypeAny).isOptional());
    assert.deepEqual(requiredInZod, required, `${name}: required fields differ`);
  }
});

test('the manifest and its fixtures are present', () => {
  const manifest = fixtures();
  assert.ok(manifest.length > 0, 'the manifest lists no fixtures');
  for (const entry of manifest) {
    assert.ok(entry.path.startsWith(entry.expect.valid ? 'valid/' : 'invalid/'), `${entry.path} is in the wrong folder`);
    const document = loadFixture(entry.path);
    assert.equal(document.contractVersion ?? '1.0', '1.0', `${entry.path} carries an unexpected contract version`);
  }
});

for (const entry of fixtures()) {
  test(`fixture ${entry.path}`, () => {
    const document = loadFixture(entry.path);
    const zodSchema = zodSchemas[entry.schema];
    assert.ok(zodSchema, `no zod schema is registered for ${entry.schema}`);

    const schemaErrors = registry.validate(document, entry.schema);
    const violations = runChecks(entry.schema, document);
    const zodResult = zodSchema.safeParse(document);
    const codes = violations.map((violation) => violation.code);

    assert.equal(
      zodResult.success,
      schemaErrors.length === 0,
      `zod and JSON Schema disagree: zod=${zodResult.success ? 'accepted' : JSON.stringify(zodResult.error.issues.slice(0, 3))} schema=${JSON.stringify(schemaErrors.slice(0, 3))}`,
    );

    if (entry.expect.valid) {
      assert.deepEqual(schemaErrors, [], `a valid fixture must satisfy the schema`);
      assert.deepEqual(codes, [], `a valid fixture must satisfy every contract rule`);
      assert.ok(zodResult.success, 'a valid fixture must be accepted by zod');
      return;
    }

    if (entry.expect.code === 'schema') {
      assert.ok(schemaErrors.length > 0, 'the fixture was expected to fail the schema');
      assert.ok(!zodResult.success, 'zod must also reject the schema-invalid fixture');
      return;
    }

    assert.deepEqual(schemaErrors, [], 'a semantically invalid fixture must still be structurally valid');
    assert.ok(zodResult.success, 'a semantically invalid fixture must still be structurally valid');
    assert.ok(
      codes.includes(entry.expect.code),
      `expected the fixture to trip ${entry.expect.code}, found ${JSON.stringify([...new Set(codes)])}`,
    );
  });
}

test('the fixture directory holds no unreferenced documents', () => {
  const manifest = fixtures();
  const referenced = new Set(manifest.map((entry) => entry.path));
  const onDisk = ['valid', 'invalid'].flatMap((folder) =>
    readdirSync(`${FIXTURE_DIR}/${folder}`).map((file) => `${folder}/${file}`),
  );
  for (const path of onDisk) {
    assert.ok(referenced.has(path), `${path} is not listed in the manifest`);
  }
  assert.equal(onDisk.length, manifest.length, 'the manifest and the fixture directory disagree');
});
