/**
 * Approved Teekirol MCP catalog.
 *
 * Owns the reviewed tool descriptors, their closed JSON Schemas, name lookup and
 * a pure synchronous call that returns either a fixed application object or one
 * fixed error code. Reviewed literals live here in validated form; the shipped
 * copies live in `data/` and must match them exactly. Protocol framing, RPC
 * error classification and SDK registration belong to later modules.
 */
import { z } from 'zod';

/** Maximum size of one compact application object, in UTF-8 bytes. */
export const MAX_APPLICATION_BYTES = 4096;

const EXCERPT =
  'The preview SDK exposes getConversation for conversation state and listMessages for a message page. Both GET requests carry zero body bytes. The empty-conversation fixture shows the seven fields of a synthetic getConversation success before a case is attached.';

export type ToolName =
  | 'teekirol_find_docs'
  | 'teekirol_read_doc'
  | 'teekirol_get_operation'
  | 'teekirol_read_fixture';

export const TOOL_NAMES: readonly ToolName[] = [
  'teekirol_find_docs',
  'teekirol_read_doc',
  'teekirol_get_operation',
  'teekirol_read_fixture',
];

export type ToolErrorCode = 'INVALID_ARGUMENT' | 'CATALOG_UNAVAILABLE' | 'INTERNAL_ERROR';

export interface ToolAnnotations {
  readonly readOnlyHint: true;
  readonly destructiveHint: false;
  readonly idempotentHint: true;
  readonly openWorldHint: false;
}

export const ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export type JsonSchema = Record<string, unknown>;

export interface ToolDescriptor {
  readonly name: ToolName;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly annotations: ToolAnnotations;
}

/** Reviewed data owned by `data/`, as loaded from the four JSON modules. */
export interface CatalogFiles {
  readonly provenance: unknown;
  readonly catalog: unknown;
  readonly contract: unknown;
  readonly fixture: unknown;
}

// --- reviewed literals -------------------------------------------------------

const sourceRecord = z.strictObject({
  status: z.literal('curated-preview'),
  commit: z.literal('42809b39fc0c86ab066543eb8e69edec450745e2'),
  path: z.literal('packages/conversations/openapi/v1.yaml'),
  blob: z.literal('7b731571fd1c132d8cfd2bc4639ce26032336828'),
  sha256: z.literal('bc0d195864cf0c4ef929af6754e7bd1f97dfe8d5b8b5d6c8f0a3868c14c10c9d'),
});

const guideRecord = z.strictObject({
  id: z.literal('sdk-read-quickstart'),
  title: z.literal('Conversations SDK read quickstart'),
  summary: z.literal('Inspect two preview GET contracts and an empty conversation fixture.'),
});

const catalogFileRecord = z.strictObject({
  topics: z.tuple([z.literal('sdk'), z.literal('reads')]),
  documents: z.tuple([guideRecord]),
  excerpt: z.literal(EXCERPT),
});

const conversationIdParameter = z.strictObject({
  name: z.literal('conversationId'),
  in: z.literal('path'),
  required: z.literal(true),
});

const subjectParameter = z.strictObject({
  name: z.literal('X-Teekirol-Subject'),
  in: z.literal('header'),
  required: z.literal(true),
});

const limitParameter = z.strictObject({
  name: z.literal('limit'),
  in: z.literal('query'),
  required: z.literal(false),
});

const cursorParameter = z.strictObject({
  name: z.literal('cursor'),
  in: z.literal('query'),
  required: z.literal(false),
});

const readScopes = z.tuple([z.literal('conversations:read')]);

const getConversationRecord = z.strictObject({
  operationId: z.literal('getConversation'),
  method: z.literal('GET'),
  path: z.literal('/v1/conversations/{conversationId}'),
  parameters: z.tuple([conversationIdParameter, subjectParameter]),
  bodyRule: z.literal('zero-bytes'),
  scopes: readScopes,
  responses: z.strictObject({
    '200': z.literal('#/components/schemas/ConversationState'),
    '400': z.literal('#/components/responses/BadRequest'),
    '401': z.literal('#/components/responses/InvalidCredential'),
    '403': z.literal('#/components/responses/InsufficientScope'),
    '404': z.literal('#/components/responses/NotFound'),
    '413': z.literal('#/components/responses/PayloadTooLarge'),
    '429': z.literal('#/components/responses/RateLimited'),
    '503': z.literal('#/components/responses/TemporarilyUnavailable'),
  }),
});

const listMessagesRecord = z.strictObject({
  operationId: z.literal('listMessages'),
  method: z.literal('GET'),
  path: z.literal('/v1/conversations/{conversationId}/messages'),
  parameters: z.tuple([conversationIdParameter, subjectParameter, limitParameter, cursorParameter]),
  bodyRule: z.literal('zero-bytes'),
  scopes: readScopes,
  responses: z.strictObject({
    '200': z.literal('#/components/schemas/MessagePage'),
    '400': z.literal('#/components/responses/BadRequestOrInvalidCursor'),
    '401': z.literal('#/components/responses/InvalidCredential'),
    '403': z.literal('#/components/responses/InsufficientScopeOrVerification'),
    '404': z.literal('#/components/responses/NotFound'),
    '413': z.literal('#/components/responses/PayloadTooLarge'),
    '429': z.literal('#/components/responses/RateLimited'),
    '503': z.literal('#/components/responses/TemporarilyUnavailable'),
  }),
});

const contractRecord = z.strictObject({
  operations: z.tuple([getConversationRecord, listMessagesRecord]),
});

const fixtureRecord = z.strictObject({
  fixtureId: z.literal('empty-conversation'),
  mode: z.literal('synthetic'),
  operationId: z.literal('getConversation'),
  status: z.literal(200),
  body: z.strictObject({
    conversationId: z.literal('00000000-0000-4000-8000-000000000001'),
    createdAt: z.literal('2025-01-01T00:00:00.000Z'),
    access: z.literal('empty'),
    verificationState: z.literal('none'),
    challenge: z.null(),
    retrySubmissionId: z.null(),
    handoff: z.null(),
  }),
});

const reviewedDataRecord = z.strictObject({
  provenance: sourceRecord,
  catalog: catalogFileRecord,
  contract: contractRecord,
  fixture: fixtureRecord,
});

export type CatalogData = z.infer<typeof reviewedDataRecord>;

type Source = CatalogData['provenance'];
type Guide = CatalogData['catalog']['documents'][number];
type Fixture = CatalogData['fixture'];

/** One ordered parameter triple as the projections emit it. */
interface ParameterView {
  readonly name: string;
  readonly in: string;
  readonly required: boolean;
}

/** One operation projection, read structurally so both alternatives share helpers. */
interface OperationView {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly parameters: readonly ParameterView[];
  readonly bodyRule: string;
  readonly scopes: readonly string[];
  readonly responses: Readonly<Record<string, string>>;
}

// --- closed JSON Schema builders ---------------------------------------------

const stringLiteral = (...values: readonly string[]): JsonSchema => ({ type: 'string', enum: [...values] });

const integerLiteral = (...values: readonly number[]): JsonSchema => ({ type: 'integer', enum: [...values] });

const booleanLiteral = (value: boolean): JsonSchema => ({ type: 'boolean', enum: [value] });

const nullSchema: JsonSchema = { type: 'null' };

const closedObject = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const fixedTuple = (prefixItems: readonly JsonSchema[]): JsonSchema => ({
  type: 'array',
  prefixItems: [...prefixItems],
  minItems: prefixItems.length,
  maxItems: prefixItems.length,
});

const sourceSchema = (source: Source): JsonSchema =>
  closedObject({
    status: stringLiteral(source.status),
    commit: stringLiteral(source.commit),
    path: stringLiteral(source.path),
    blob: stringLiteral(source.blob),
    sha256: stringLiteral(source.sha256),
  });

const guideSchema = (guide: Guide): JsonSchema =>
  closedObject({
    id: stringLiteral(guide.id),
    title: stringLiteral(guide.title),
    summary: stringLiteral(guide.summary),
  });

const parameterSchema = (parameter: ParameterView): JsonSchema =>
  closedObject({
    name: stringLiteral(parameter.name),
    in: stringLiteral(parameter.in),
    required: booleanLiteral(parameter.required),
  });

const operationSchema = (operation: OperationView, source: Source): JsonSchema =>
  closedObject({
    operationId: stringLiteral(operation.operationId),
    method: stringLiteral(operation.method),
    path: stringLiteral(operation.path),
    parameters: fixedTuple(operation.parameters.map(parameterSchema)),
    bodyRule: stringLiteral(operation.bodyRule),
    scopes: fixedTuple(operation.scopes.map((scope) => stringLiteral(scope))),
    responses: closedObject(
      Object.fromEntries(
        Object.entries(operation.responses).map(([status, reference]): [string, JsonSchema] => [
          status,
          stringLiteral(reference),
        ]),
      ),
    ),
    source: sourceSchema(source),
  });

const fixtureSchema = (fixture: Fixture, source: Source): JsonSchema =>
  closedObject({
    fixtureId: stringLiteral(fixture.fixtureId),
    mode: stringLiteral(fixture.mode),
    operationId: stringLiteral(fixture.operationId),
    status: integerLiteral(fixture.status),
    body: closedObject({
      conversationId: stringLiteral(fixture.body.conversationId),
      createdAt: stringLiteral(fixture.body.createdAt),
      access: stringLiteral(fixture.body.access),
      verificationState: stringLiteral(fixture.body.verificationState),
      challenge: nullSchema,
      retrySubmissionId: nullSchema,
      handoff: nullSchema,
    }),
    source: sourceSchema(source),
  });

/** The distinct values of one scalar field, pinned as a single closed enum. */
const distinctLiterals = (values: readonly string[]): JsonSchema => stringLiteral(...new Set(values));

/**
 * The operation projection root: one closed object that declares every output
 * property and requires it, holding the two exact projections as whole
 * alternatives so a single branch must match in full. Each shared scalar field
 * is pinned to the enum of the values the alternatives actually carry.
 */
const operationRootSchema = (operations: readonly OperationView[], source: Source): JsonSchema => {
  const properties: Record<string, JsonSchema> = {
    operationId: distinctLiterals(operations.map((entry) => entry.operationId)),
    method: distinctLiterals(operations.map((entry) => entry.method)),
    path: distinctLiterals(operations.map((entry) => entry.path)),
    parameters: { type: 'array' },
    bodyRule: distinctLiterals(operations.map((entry) => entry.bodyRule)),
    scopes: { type: 'array' },
    responses: { type: 'object' },
    source: sourceSchema(source),
  };
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
    anyOf: operations.map((operation) => operationSchema(operation, source)),
  };
};

// --- descriptors -------------------------------------------------------------

/** The four approved descriptors, in catalog order, built from reviewed data. */
export function describeTools(data: CatalogData): readonly ToolDescriptor[] {
  const guide = data.catalog.documents[0];
  const source = sourceSchema(data.provenance);
  return [
    {
      name: 'teekirol_find_docs',
      inputSchema: closedObject({ topic: stringLiteral(...data.catalog.topics) }),
      outputSchema: closedObject({
        topic: stringLiteral(...data.catalog.topics),
        documents: fixedTuple([guideSchema(guide)]),
        source,
      }),
      annotations: ANNOTATIONS,
    },
    {
      name: 'teekirol_read_doc',
      inputSchema: closedObject({ id: stringLiteral(guide.id) }),
      outputSchema: closedObject({
        id: stringLiteral(guide.id),
        title: stringLiteral(guide.title),
        excerpt: stringLiteral(data.catalog.excerpt),
        source,
      }),
      annotations: ANNOTATIONS,
    },
    {
      name: 'teekirol_get_operation',
      inputSchema: closedObject({
        operationId: stringLiteral(...data.contract.operations.map((operation) => operation.operationId)),
      }),
      outputSchema: operationRootSchema(data.contract.operations, data.provenance),
      annotations: ANNOTATIONS,
    },
    {
      name: 'teekirol_read_fixture',
      inputSchema: closedObject({ fixtureId: stringLiteral(data.fixture.fixtureId) }),
      outputSchema: fixtureSchema(data.fixture, data.provenance),
      annotations: ANNOTATIONS,
    },
  ];
}

// --- dispatch ----------------------------------------------------------------

export interface CatalogDeps {
  /** Test-only serialization seam; defaults to `encodeApplication`. */
  readonly encode?: (application: unknown) => string;
  /**
   * Test-only source seam. Supplies the raw reviewed records validated at call
   * time; defaults to the validated data the descriptors were built from.
   */
  readonly records?: () => CatalogFiles;
}

export interface ToolSuccess {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly structuredContent: Record<string, unknown>;
}

export interface ToolFailure {
  readonly content: readonly { readonly type: 'text'; readonly text: ToolErrorCode }[];
  readonly isError: true;
}

export type CallOutcome =
  | { readonly ok: true; readonly result: ToolSuccess }
  | { readonly ok: false; readonly reason: ToolErrorCode; readonly result: ToolFailure }
  | { readonly ok: false; readonly reason: 'unknown-tool' };

export interface ToolCatalog {
  readonly descriptors: readonly ToolDescriptor[];
  hasTool(name: string): boolean;
  call(name: string, args?: unknown): CallOutcome;
}

/** Raised when reviewed data fails validation; the message is a fixed code. */
export class CatalogDataError extends Error {
  constructor() {
    super('CATALOG_UNAVAILABLE');
    this.name = 'CatalogDataError';
  }
}

class CatalogUnavailable extends Error {
  constructor() {
    super('CATALOG_UNAVAILABLE');
    this.name = 'CatalogUnavailable';
  }
}

const inputRecords = {
  teekirol_find_docs: z.strictObject({ topic: z.enum(['sdk', 'reads']) }),
  teekirol_read_doc: z.strictObject({ id: z.literal('sdk-read-quickstart') }),
  teekirol_get_operation: z.strictObject({ operationId: z.enum(['getConversation', 'listMessages']) }),
  teekirol_read_fixture: z.strictObject({ fixtureId: z.literal('empty-conversation') }),
} as const;

const probes: readonly { readonly name: ToolName; readonly arguments: Record<string, string> }[] = [
  { name: 'teekirol_find_docs', arguments: { topic: 'sdk' } },
  { name: 'teekirol_find_docs', arguments: { topic: 'reads' } },
  { name: 'teekirol_read_doc', arguments: { id: 'sdk-read-quickstart' } },
  { name: 'teekirol_get_operation', arguments: { operationId: 'getConversation' } },
  { name: 'teekirol_get_operation', arguments: { operationId: 'listMessages' } },
  { name: 'teekirol_read_fixture', arguments: { fixtureId: 'empty-conversation' } },
];

export function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

/** Encode one application object and enforce the compact JSON byte cap. */
export function encodeApplication(application: unknown): string {
  const text = JSON.stringify(application);
  if (typeof text !== 'string') throw new CatalogUnavailable();
  if (new TextEncoder().encode(text).byteLength > MAX_APPLICATION_BYTES) throw new CatalogUnavailable();
  return text;
}

/**
 * Validate the four reviewed data files: strict structure, exact literals and a
 * successful, size-checked call for every approved argument combination.
 */
export function parseCatalogData(files: CatalogFiles): CatalogData {
  const parsed = reviewedDataRecord.safeParse(files);
  if (!parsed.success) throw new CatalogDataError();
  const data = parsed.data;
  for (const probe of probes) {
    if (callTool(data, probe.name, probe.arguments, {}).ok !== true) throw new CatalogDataError();
  }
  return data;
}

/** Build the fixed catalog over already validated reviewed data. */
export function createCatalog(data: CatalogData, deps: CatalogDeps = {}): ToolCatalog {
  const records: () => CatalogFiles = deps.records ?? (() => data);
  return {
    descriptors: describeTools(data),
    hasTool: isToolName,
    call: (name, args) => callTool(records(), name, args, deps),
  };
}

function callTool(files: CatalogFiles, name: string, args: unknown, deps: CatalogDeps): CallOutcome {
  switch (name) {
    case 'teekirol_find_docs': {
      const parsed = inputRecords.teekirol_find_docs.safeParse(absentAsEmpty(args));
      if (!parsed.success) return failure('INVALID_ARGUMENT');
      const catalog = catalogFileRecord.safeParse(files.catalog);
      const source = sourceRecord.safeParse(files.provenance);
      if (!catalog.success || !source.success) return failure('CATALOG_UNAVAILABLE');
      const guide = catalog.data.documents[0];
      return deliver(() => ({ topic: parsed.data.topic, documents: [guide], source: source.data }), deps);
    }
    case 'teekirol_read_doc': {
      const parsed = inputRecords.teekirol_read_doc.safeParse(absentAsEmpty(args));
      if (!parsed.success) return failure('INVALID_ARGUMENT');
      const catalog = catalogFileRecord.safeParse(files.catalog);
      const source = sourceRecord.safeParse(files.provenance);
      if (!catalog.success || !source.success) return failure('CATALOG_UNAVAILABLE');
      const guide = catalog.data.documents.find((document) => document.id === parsed.data.id);
      if (guide === undefined) return failure('CATALOG_UNAVAILABLE');
      return deliver(
        () => ({ id: guide.id, title: guide.title, excerpt: catalog.data.excerpt, source: source.data }),
        deps,
      );
    }
    case 'teekirol_get_operation': {
      const parsed = inputRecords.teekirol_get_operation.safeParse(absentAsEmpty(args));
      if (!parsed.success) return failure('INVALID_ARGUMENT');
      const contract = contractRecord.safeParse(files.contract);
      const source = sourceRecord.safeParse(files.provenance);
      if (!contract.success || !source.success) return failure('CATALOG_UNAVAILABLE');
      const operation = contract.data.operations.find((entry) => entry.operationId === parsed.data.operationId);
      if (operation === undefined) return failure('CATALOG_UNAVAILABLE');
      return deliver(
        () => ({
          operationId: operation.operationId,
          method: operation.method,
          path: operation.path,
          parameters: operation.parameters,
          bodyRule: operation.bodyRule,
          scopes: operation.scopes,
          responses: operation.responses,
          source: source.data,
        }),
        deps,
      );
    }
    case 'teekirol_read_fixture': {
      const parsed = inputRecords.teekirol_read_fixture.safeParse(absentAsEmpty(args));
      if (!parsed.success) return failure('INVALID_ARGUMENT');
      const fixture = fixtureRecord.safeParse(files.fixture);
      const source = sourceRecord.safeParse(files.provenance);
      if (!fixture.success || !source.success) return failure('CATALOG_UNAVAILABLE');
      return deliver(
        () => ({
          fixtureId: fixture.data.fixtureId,
          mode: fixture.data.mode,
          operationId: fixture.data.operationId,
          status: fixture.data.status,
          body: fixture.data.body,
          source: source.data,
        }),
        deps,
      );
    }
    default:
      return { ok: false, reason: 'unknown-tool' };
  }
}

function absentAsEmpty(args: unknown): unknown {
  return args === undefined ? {} : args;
}

function deliver(application: () => Record<string, unknown>, deps: CatalogDeps): CallOutcome {
  try {
    const value = application();
    const text = (deps.encode ?? encodeApplication)(value);
    return { ok: true, result: { content: [{ type: 'text', text }], structuredContent: value } };
  } catch (error) {
    return failure(error instanceof CatalogUnavailable ? 'CATALOG_UNAVAILABLE' : 'INTERNAL_ERROR');
  }
}

function failure(reason: ToolErrorCode): CallOutcome {
  return { ok: false, reason, result: { content: [{ type: 'text', text: reason }], isError: true } };
}
