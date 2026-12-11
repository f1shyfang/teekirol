/**
 * Unit evidence for the approved tool catalog.
 *
 * Imports `src/tools.ts` through a temporary esbuild bundle so the suite never
 * depends on `dist` or on shelling out. Expected values are held here, not taken
 * from the module under test.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = await mkdtemp(path.join(tmpdir(), 'teekirol-mcp-tools-'));
const entryPoint = path.join(scratch, 'tools.mjs');

await esbuild.build({
  entryPoints: [path.join(packageRoot, 'src', 'tools.ts')],
  outfile: entryPoint,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'silent',
});

const tools = await import(pathToFileURL(entryPoint).href);
test.after(() => rm(scratch, { recursive: true, force: true }));

const readJson = async (relative) =>
  JSON.parse(await readFile(path.join(packageRoot, relative), 'utf8'));

const reviewedFiles = {
  provenance: await readJson('data/provenance.json'),
  catalog: await readJson('data/catalog.json'),
  contract: await readJson('data/contracts/conversations-read-v1.json'),
  fixture: await readJson('data/fixtures/empty-conversation.json'),
};

// --- independently held expectations -----------------------------------------

const SOURCE = {
  status: 'curated-preview',
  commit: '42809b39fc0c86ab066543eb8e69edec450745e2',
  path: 'packages/conversations/openapi/v1.yaml',
  blob: '7b731571fd1c132d8cfd2bc4639ce26032336828',
  sha256: 'bc0d195864cf0c4ef929af6754e7bd1f97dfe8d5b8b5d6c8f0a3868c14c10c9d',
};

const GUIDE = {
  id: 'sdk-read-quickstart',
  title: 'Conversations SDK read quickstart',
  summary: 'Inspect two preview GET contracts and an empty conversation fixture.',
};

const EXCERPT =
  'The preview SDK exposes getConversation for conversation state and listMessages for a message page. Both GET requests carry zero body bytes. The empty-conversation fixture shows the seven fields of a synthetic getConversation success before a case is attached.';

const ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const CONVERSATION_ID_PARAMETER = { name: 'conversationId', in: 'path', required: true };
const SUBJECT_PARAMETER = { name: 'X-Teekirol-Subject', in: 'header', required: true };
const LIMIT_PARAMETER = { name: 'limit', in: 'query', required: false };
const CURSOR_PARAMETER = { name: 'cursor', in: 'query', required: false };

const GET_CONVERSATION = {
  operationId: 'getConversation',
  method: 'GET',
  path: '/v1/conversations/{conversationId}',
  parameters: [CONVERSATION_ID_PARAMETER, SUBJECT_PARAMETER],
  bodyRule: 'zero-bytes',
  scopes: ['conversations:read'],
  responses: {
    '200': '#/components/schemas/ConversationState',
    '400': '#/components/responses/BadRequest',
    '401': '#/components/responses/InvalidCredential',
    '403': '#/components/responses/InsufficientScope',
    '404': '#/components/responses/NotFound',
    '413': '#/components/responses/PayloadTooLarge',
    '429': '#/components/responses/RateLimited',
    '503': '#/components/responses/TemporarilyUnavailable',
  },
};

const LIST_MESSAGES = {
  operationId: 'listMessages',
  method: 'GET',
  path: '/v1/conversations/{conversationId}/messages',
  parameters: [CONVERSATION_ID_PARAMETER, SUBJECT_PARAMETER, LIMIT_PARAMETER, CURSOR_PARAMETER],
  bodyRule: 'zero-bytes',
  scopes: ['conversations:read'],
  responses: {
    '200': '#/components/schemas/MessagePage',
    '400': '#/components/responses/BadRequestOrInvalidCursor',
    '401': '#/components/responses/InvalidCredential',
    '403': '#/components/responses/InsufficientScopeOrVerification',
    '404': '#/components/responses/NotFound',
    '413': '#/components/responses/PayloadTooLarge',
    '429': '#/components/responses/RateLimited',
    '503': '#/components/responses/TemporarilyUnavailable',
  },
};

const FIXTURE_BODY = {
  conversationId: '00000000-0000-4000-8000-000000000001',
  createdAt: '2025-01-01T00:00:00.000Z',
  access: 'empty',
  verificationState: 'none',
  challenge: null,
  retrySubmissionId: null,
  handoff: null,
};

const TOOL_NAMES = [
  'teekirol_find_docs',
  'teekirol_read_doc',
  'teekirol_get_operation',
  'teekirol_read_fixture',
];

const SUCCESSFUL_CALLS = [
  {
    name: 'teekirol_find_docs',
    arguments: { topic: 'sdk' },
    application: { topic: 'sdk', documents: [GUIDE], source: SOURCE },
  },
  {
    name: 'teekirol_find_docs',
    arguments: { topic: 'reads' },
    application: { topic: 'reads', documents: [GUIDE], source: SOURCE },
  },
  {
    name: 'teekirol_read_doc',
    arguments: { id: 'sdk-read-quickstart' },
    application: { id: GUIDE.id, title: GUIDE.title, excerpt: EXCERPT, source: SOURCE },
  },
  {
    name: 'teekirol_get_operation',
    arguments: { operationId: 'getConversation' },
    application: { ...GET_CONVERSATION, source: SOURCE },
  },
  {
    name: 'teekirol_get_operation',
    arguments: { operationId: 'listMessages' },
    application: { ...LIST_MESSAGES, source: SOURCE },
  },
  {
    name: 'teekirol_read_fixture',
    arguments: { fixtureId: 'empty-conversation' },
    application: {
      fixtureId: 'empty-conversation',
      mode: 'synthetic',
      operationId: 'getConversation',
      status: 200,
      body: FIXTURE_BODY,
      source: SOURCE,
    },
  },
];

const ERROR_CASES = [
  { name: 'teekirol_find_docs', arguments: undefined, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_find_docs', arguments: {}, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_find_docs', arguments: { topic: 'docs' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_find_docs', arguments: { topic: 'SDK' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_find_docs', arguments: { topic: 'sdk', scope: 'reads' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_doc', arguments: null, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_doc', arguments: ['sdk-read-quickstart'], reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_doc', arguments: 'sdk-read-quickstart', reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_doc', arguments: { id: 'sdk-read-quickstart', excerpt: '' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_get_operation', arguments: { operationId: 'sendMessage' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_get_operation', arguments: { operationId: 'getconversation' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_fixture', arguments: { fixtureId: 'empty' }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_fixture', arguments: { fixtureId: 'empty-conversation', reset: true }, reason: 'INVALID_ARGUMENT' },
  { name: 'teekirol_read_fixture', arguments: true, reason: 'INVALID_ARGUMENT' },
];

const cloneReviewedFiles = () => structuredClone(reviewedFiles);

const catalogFor = (files, deps) => tools.createCatalog(files, deps);

// --- catalog shape -----------------------------------------------------------

test('publishes the four approved descriptors in catalog order', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  assert.deepEqual(
    catalog.descriptors.map((descriptor) => descriptor.name),
    TOOL_NAMES,
  );
  assert.deepEqual(tools.TOOL_NAMES, TOOL_NAMES);
  for (const descriptor of catalog.descriptors) {
    assert.deepEqual(descriptor.annotations, ANNOTATIONS);
    assert.deepEqual(Object.keys(descriptor).sort(), ['annotations', 'inputSchema', 'name', 'outputSchema']);
    assert.equal(catalog.hasTool(descriptor.name), true);
  }
  assert.equal(catalog.hasTool('teekirol_write_doc'), false);
});

test('closes every nested object and pins every array length and order', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  for (const descriptor of catalog.descriptors) {
    assertClosedSchema(descriptor.inputSchema, `${descriptor.name} input`);
    assertClosedSchema(descriptor.outputSchema, `${descriptor.name} output`);
  }
});

test('publishes the approved input contract with no optional arguments', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  const expected = {
    teekirol_find_docs: { topic: ['sdk', 'reads'] },
    teekirol_read_doc: { id: ['sdk-read-quickstart'] },
    teekirol_get_operation: { operationId: ['getConversation', 'listMessages'] },
    teekirol_read_fixture: { fixtureId: ['empty-conversation'] },
  };
  for (const descriptor of catalog.descriptors) {
    const schema = descriptor.inputSchema;
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(expected[descriptor.name]));
    assert.deepEqual(
      Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, value.enum])),
      expected[descriptor.name],
    );
    for (const value of Object.values(schema.properties)) {
      assert.equal(value.type, 'string');
    }
  }
});

test('binds both operation projections as whole closed alternatives', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  const descriptor = catalog.descriptors[2];
  assert.equal(descriptor.name, 'teekirol_get_operation');
  assert.equal(descriptor.outputSchema.type, 'object');
  assert.equal(descriptor.outputSchema.additionalProperties, false);
  assert.equal(descriptor.outputSchema.anyOf.length, 2);
  assert.deepEqual(descriptor.outputSchema.required, [
    'operationId',
    'method',
    'path',
    'parameters',
    'bodyRule',
    'scopes',
    'responses',
    'source',
  ]);
  assert.deepEqual(Object.keys(descriptor.outputSchema.properties), descriptor.outputSchema.required);
  assert.deepEqual(descriptor.outputSchema.properties.operationId.enum, ['getConversation', 'listMessages']);
  assert.deepEqual(descriptor.outputSchema.properties.method.enum, ['GET']);
  assert.deepEqual(descriptor.outputSchema.properties.bodyRule.enum, ['zero-bytes']);
  assert.deepEqual(descriptor.outputSchema.properties.parameters, { type: 'array' });
  assert.deepEqual(descriptor.outputSchema.properties.scopes, { type: 'array' });
  assert.deepEqual(descriptor.outputSchema.properties.responses, { type: 'object' });
  assert.deepEqual([...descriptor.outputSchema.properties.source.required].sort(), [
    'blob',
    'commit',
    'path',
    'sha256',
    'status',
  ]);
  assert.deepEqual(
    descriptor.outputSchema.anyOf.map(projectionOf),
    [GET_CONVERSATION, LIST_MESSAGES],
  );
  const readDoc = catalog.descriptors[1].outputSchema;
  assert.deepEqual(readDoc.properties.excerpt.enum, [EXCERPT]);
  assert.deepEqual(readDoc.properties.id.enum, [GUIDE.id]);
  assert.deepEqual(readDoc.properties.title.enum, [GUIDE.title]);
  const findDocs = catalog.descriptors[0].outputSchema;
  assert.deepEqual(findDocs.properties.documents.prefixItems[0].properties.summary.enum, [GUIDE.summary]);
  const fixture = catalog.descriptors[3].outputSchema;
  assert.deepEqual(fixture.properties.status.enum, [200]);
  assert.deepEqual(fixture.properties.body.properties.access.enum, ['empty']);
  assert.deepEqual(fixture.properties.body.properties.verificationState.enum, ['none']);
  for (const key of ['challenge', 'retrySubmissionId', 'handoff']) {
    assert.deepEqual(fixture.properties.body.properties[key], { type: 'null' });
  }
});

// --- dispatch ----------------------------------------------------------------

test('returns each approved application object as structured content and compact text', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  assert.equal(tools.MAX_APPLICATION_BYTES, 4096);
  for (const { name, arguments: args, application } of SUCCESSFUL_CALLS) {
    const outcome = catalog.call(name, args);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.result.structuredContent, application);
    assert.equal(outcome.result.content.length, 1);
    assert.equal(outcome.result.content[0].type, 'text');
    assert.equal(outcome.result.content[0].text, JSON.stringify(application));
    assert.deepEqual(JSON.parse(outcome.result.content[0].text), application);
    assert.ok(Buffer.byteLength(outcome.result.content[0].text, 'utf8') <= tools.MAX_APPLICATION_BYTES);
    assert.deepEqual(Object.keys(outcome.result).sort(), ['content', 'structuredContent']);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(catalog.call('teekirol_read_doc', { id: GUIDE.id }).result.structuredContent), 'utf8') < tools.MAX_APPLICATION_BYTES);
});

test('is deterministic across catalogs and repeated calls', () => {
  const first = catalogFor(tools.parseCatalogData(reviewedFiles));
  const second = catalogFor(tools.parseCatalogData(reviewedFiles));
  for (const { name, arguments: args } of SUCCESSFUL_CALLS) {
    const left = first.call(name, args);
    const right = second.call(name, args);
    assert.deepEqual(left, right);
    assert.deepEqual(first.call(name, args), left);
  }
  assert.deepEqual(first.descriptors, second.descriptors);
});

test('rejects absent arguments, extra keys and out-of-enum values without echoing them', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  for (const { name, arguments: args, reason } of ERROR_CASES) {
    const outcome = catalog.call(name, args);
    assert.equal(outcome.ok, false, `${name} ${JSON.stringify(args)}`);
    assert.equal(outcome.reason, reason);
    assert.deepEqual(outcome.result, { content: [{ type: 'text', text: reason }], isError: true });
    assert.deepEqual(Object.keys(outcome.result).sort(), ['content', 'isError']);
    for (const rejected of ['SDK', 'docs', 'getconversation', 'sendMessage', 'sdk-read-quickstart', 'scope']) {
      assert.equal(outcome.result.content[0].text.includes(rejected), false, `${name} echoes no value`);
    }
  }
});

test('classifies unknown tool names separately from application errors', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  for (const name of ['teekirol_write_doc', 'teekirol_find_docs ', '']) {
    const outcome = catalog.call(name, {});
    assert.deepEqual(outcome, { ok: false, reason: 'unknown-tool' });
  }
});

test('reports CATALOG_UNAVAILABLE for a broken reviewed record', () => {
  const healthy = tools.parseCatalogData(reviewedFiles);
  const healthyDescriptors = catalogFor(healthy).descriptors;
  const broken = [
    { files: () => setFixture(reviewedFiles, { status: 201 }), call: ['teekirol_read_fixture', { fixtureId: 'empty-conversation' }] },
    { files: () => setFixture(reviewedFiles, { mode: 'recorded' }), call: ['teekirol_read_fixture', { fixtureId: 'empty-conversation' }] },
    { files: () => setFixture(reviewedFiles, { body: { ...FIXTURE_BODY, access: 'verified' } }), call: ['teekirol_read_fixture', { fixtureId: 'empty-conversation' }] },
    { files: () => setContract(reviewedFiles, { operations: [GET_CONVERSATION] }), call: ['teekirol_get_operation', { operationId: 'listMessages' }] },
    { files: () => setContract(reviewedFiles, { operations: [GET_CONVERSATION, { ...LIST_MESSAGES, method: 'POST' }] }), call: ['teekirol_get_operation', { operationId: 'getConversation' }] },
    { files: () => setCatalog(reviewedFiles, { excerpt: 'short' }), call: ['teekirol_read_doc', { id: GUIDE.id }] },
    { files: () => setCatalog(reviewedFiles, { documents: [] }), call: ['teekirol_find_docs', { topic: 'sdk' }] },
    { files: () => ({ ...reviewedFiles, provenance: { ...SOURCE, commit: 'deadbeef' } }), call: ['teekirol_find_docs', { topic: 'sdk' }] },
    { files: () => ({ ...reviewedFiles, contract: undefined }), call: ['teekirol_get_operation', { operationId: 'getConversation' }] },
  ];
  for (const { files, call } of broken) {
    const catalog = catalogFor(healthy, { records: files });
    assert.deepEqual(catalog.descriptors, healthyDescriptors, 'descriptors stay derived from the healthy data');
    const outcome = catalog.call(...call);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'CATALOG_UNAVAILABLE');
    assert.deepEqual(outcome.result, { content: [{ type: 'text', text: 'CATALOG_UNAVAILABLE' }], isError: true });
  }
});

test('reports INTERNAL_ERROR when a handler fails unexpectedly', () => {
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles), {
    encode: () => {
      throw new Error('serializer failed for a rejected value');
    },
  });
  const outcome = catalog.call('teekirol_read_fixture', { fixtureId: 'empty-conversation' });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'INTERNAL_ERROR');
  assert.deepEqual(outcome.result, { content: [{ type: 'text', text: 'INTERNAL_ERROR' }], isError: true });
  assert.equal(JSON.stringify(outcome).includes('serializer failed'), false);
});

test('enforces the 4 KiB compact JSON cap when encoding', () => {
  assert.throws(() => tools.encodeApplication({ padding: 'x'.repeat(tools.MAX_APPLICATION_BYTES) }), {
    message: 'CATALOG_UNAVAILABLE',
  });
  assert.equal(tools.encodeApplication({ ok: true }), '{"ok":true}');
});

// --- startup validation ------------------------------------------------------

test('accepts the reviewed data files exactly as shipped', () => {
  const data = tools.parseCatalogData(reviewedFiles);
  assert.deepEqual(data.provenance, SOURCE);
  assert.deepEqual(data.catalog.documents, [GUIDE]);
  assert.deepEqual(data.catalog.excerpt, EXCERPT);
  assert.deepEqual(data.contract.operations, [GET_CONVERSATION, LIST_MESSAGES]);
  assert.deepEqual(data.fixture.body, FIXTURE_BODY);
});

test('rejects reviewed data that drifts from the approved literals', () => {
  const drift = [
    () => ({ ...reviewedFiles, provenance: { ...SOURCE, sha256: '0'.repeat(64) } }),
    () => ({ ...reviewedFiles, provenance: { ...SOURCE, status: 'published' } }),
    () => setCatalog(reviewedFiles, { topics: ['reads', 'sdk'] }),
    () => setCatalog(reviewedFiles, { documents: [GUIDE, GUIDE] }),
    () => setCatalog(reviewedFiles, { excerpt: `${EXCERPT} ` }),
    () => setContract(reviewedFiles, { operations: [LIST_MESSAGES, GET_CONVERSATION] }),
    () => setContract(reviewedFiles, { operations: [{ ...GET_CONVERSATION, bodyRule: 'json' }, LIST_MESSAGES] }),
    () => setContract(reviewedFiles, { operations: [GET_CONVERSATION, { ...LIST_MESSAGES, scopes: ['conversations:send'] }] }),
    () => setContract(reviewedFiles, { operations: [{ ...GET_CONVERSATION, operationId: 'readConversation' }, LIST_MESSAGES] }),
    () => setContract(reviewedFiles, { operations: [{ ...GET_CONVERSATION, parameters: [...GET_CONVERSATION.parameters, LIMIT_PARAMETER] }, LIST_MESSAGES] }),
    () => setContract(reviewedFiles, { operations: [{ ...GET_CONVERSATION, responses: { ...GET_CONVERSATION.responses, '409': '#/components/responses/ConflictStartReplay' } }, LIST_MESSAGES] }),
    () => setFixture(reviewedFiles, { body: { ...FIXTURE_BODY, createdAt: '2025-01-01T00:00:00Z' } }),
    () => setFixture(reviewedFiles, { body: { ...FIXTURE_BODY, conversationId: '00000000-0000-0000-0000-000000000001' } }),
    () => setFixture(reviewedFiles, { body: { ...FIXTURE_BODY, challenge: {} } }),
    () => setFixture(reviewedFiles, { operationId: 'listMessages' }),
    () => ({ ...reviewedFiles, extra: {} }),
    () => ({ provenance: reviewedFiles.provenance, catalog: reviewedFiles.catalog, fixture: reviewedFiles.fixture }),
    () => ({ ...reviewedFiles, fixture: { ...reviewedFiles.fixture, extra: true } }),
  ];
  for (const variant of drift) {
    assert.throws(() => tools.parseCatalogData(variant()), (error) => {
      assert.equal(error instanceof tools.CatalogDataError, true);
      assert.equal(error.message, 'CATALOG_UNAVAILABLE');
      return true;
    });
  }
});

// --- observation dump for the independent oracle -----------------------------

test('writes the observation dump when the oracle asks for one', async (t) => {
  const target = process.env.TEEKIROL_MCP_OBSERVATIONS;
  if (target === undefined || target === '') return t.skip('TEEKIROL_MCP_OBSERVATIONS is not set');
  const catalog = catalogFor(tools.parseCatalogData(reviewedFiles));
  const observations = {
    tools: catalog.descriptors,
    calls: SUCCESSFUL_CALLS.map(({ name, arguments: args }) => {
      const outcome = catalog.call(name, args);
      return { name, arguments: args, result: outcome.result };
    }),
    errors: ERROR_CASES.map(({ name, arguments: args }) => {
      const outcome = catalog.call(name, args);
      return { name, arguments: args ?? null, reason: outcome.reason, result: outcome.result };
    }),
  };
  await writeFile(target, `${JSON.stringify(observations, null, 2)}\n`);
  assert.deepEqual(observations.tools.map((tool) => tool.name), TOOL_NAMES);
  assert.equal(observations.calls.length, SUCCESSFUL_CALLS.length);
  assert.equal(observations.errors.length, ERROR_CASES.length);
});

// --- helpers -----------------------------------------------------------------

function setCatalog(files, overrides) {
  return { ...files, catalog: { ...files.catalog, ...overrides } };
}

function setContract(files, overrides) {
  return { ...files, contract: { ...files.contract, ...overrides } };
}

function setFixture(files, overrides) {
  return { ...files, fixture: { ...files.fixture, ...overrides } };
}

function projectionOf(alternative) {
  const properties = alternative.properties;
  return {
    operationId: properties.operationId.enum[0],
    method: properties.method.enum[0],
    path: properties.path.enum[0],
    parameters: properties.parameters.prefixItems.map((parameter) => ({
      name: parameter.properties.name.enum[0],
      in: parameter.properties.in.enum[0],
      required: parameter.properties.required.enum[0],
    })),
    bodyRule: properties.bodyRule.enum[0],
    scopes: properties.scopes.prefixItems.map((scope) => scope.enum[0]),
    responses: Object.fromEntries(
      Object.entries(properties.responses.properties).map(([status, reference]) => [status, reference.enum[0]]),
    ),
  };
}

function assertClosedSchema(node, where) {
  if (node === null || typeof node !== 'object') return;
  if ('anyOf' in node) {
    assert.equal(node.type, 'object', where);
    assert.equal(node.additionalProperties, false, where);
    assert.deepEqual(Object.keys(node).sort(), ['additionalProperties', 'anyOf', 'properties', 'required', 'type'], where);
    assert.deepEqual(node.required, Object.keys(node.properties), where);
    for (const [key, value] of Object.entries(node.properties)) {
      assert.equal('$ref' in value, false, `${where}.${key} omits $ref`);
      if (Object.keys(value).length === 1) {
        assert.equal(['array', 'object'].includes(value.type), true, `${where}.${key} declares a container type`);
      } else {
        assertClosedSchema(value, `${where}.${key}`);
      }
    }
    for (const [index, value] of node.anyOf.entries()) {
      assertClosedSchema(value, `${where}.anyOf[${index}]`);
    }
    return;
  }
  if ('prefixItems' in node) {
    assert.equal(node.type, 'array', where);
    assert.equal(node.items, undefined, where);
    assert.equal(node.minItems, node.prefixItems.length, where);
    assert.equal(node.maxItems, node.prefixItems.length, where);
    for (const [index, value] of node.prefixItems.entries()) {
      assertClosedSchema(value, `${where}[${index}]`);
    }
    return;
  }
  if ('properties' in node && !('anyOf' in node)) {
    assert.equal(node.type, 'object', where);
    assert.equal(node.additionalProperties, false, where);
    assert.deepEqual(node.required, Object.keys(node.properties), where);
    for (const [key, value] of Object.entries(node.properties)) {
      assertClosedSchema(value, `${where}.${key}`);
    }
    return;
  }
  assert.ok('type' in node, `${where} declares a type`);
  assert.equal(node.additionalProperties, undefined, where);
  assert.equal(node.prefixItems, undefined, where);
  for (const keyword of ['$ref', 'oneOf', 'allOf', 'not']) {
    assert.equal(keyword in node, false, `${where} omits ${keyword}`);
  }
  if ('enum' in node) {
    assert.equal(node.type === 'string' || node.type === 'integer' || node.type === 'boolean', true, where);
    assert.ok(node.enum.length >= 1, where);
    for (const value of node.enum) {
      assert.equal(typeof value, node.type === 'integer' ? 'number' : node.type === 'boolean' ? 'boolean' : 'string', where);
    }
    return;
  }
  assert.equal(node.type, 'null', where);
}
