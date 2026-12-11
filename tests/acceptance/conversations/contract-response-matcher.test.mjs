/**
 * The one shared response matcher, held against itself and against the installed artifact's schema.
 *
 * Both mounted drivers hold a real answer's body against the schema the installed package declares
 * for it, through `lib/contract-answers.mjs` alone. This file proves that walker in two halves, and
 * each half can run on its own:
 *
 *   * benign synthetic schema facts, built in memory from `extractContractFacts`, prove the rules
 *     themselves: membership in a declared JSON type union (`null`-only branches, integers, numbers,
 *     booleans, arrays distinct from objects, values no JSON document can carry), `enum` and `const`
 *     on `null` included, `required` names and closure, `pattern`/`minLength`/`maxLength` in code
 *     points, `$ref` and `allOf` intersections, `anyOf` alternatives that must hold completely,
 *     bounded findings whose text never carries the received value, and one composed
 *     operation-local error envelope. These need no interpreter, no installation and no service;
 *   * the artifact's own v1 schemas, read through the existing loader from the **external
 *     installation** the parser group's commands already receive — `CONVERSATIONS_HTTP_CONSUMER_DIR`
 *     resolved inside its own `node_modules` and proved byte for byte the checked-in candidate, and
 *     `CONVERSATIONS_HTTP_PYTHON` as the interpreter that loads it. Those cases hold `Page.nextCursor`
 *     and `State.challenge`, `State.retrySubmissionId` and `State.handoff` at their legitimate null
 *     and non-null answers, then at a wrong scalar, an array, a malformed object, an invalid enum, an
 *     empty cursor and a missing required property, plus one operation-local refusal envelope.
 *
 * No value here came from a customer, a database or a running surface: every body is a small,
 * benign, synthetic document written beside its expectation. Nothing in this file prints a value it
 * walked, and nothing of the checked-in contract is written.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { contractShapeIssues, declaredAnswer, requiredHeaderNames } from './lib/contract-answers.mjs';
import { extractContractFacts, readContractArtifact } from './lib/contract-artifact.mjs';
import { resolveInstalledContractArtifact } from './lib/installed-artifact.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** The approved candidate artifact: what the external installation has to be shipping. */
const CANDIDATE_ARTIFACT = join(ROOT, 'packages/conversations/openapi/v1.yaml');

// ------------------------------------------------------------------------------------- fixtures

/** One benign canonical UUIDv4, used as a synthetic identifier and never generated from anything. */
const UUID_V4 = '8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31';

/** One benign server-generated identifier, in the wire shape the artifact allows. */
const UUID_SERVER = '0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d';

/** One benign timestamp in the artifact's exact millisecond form. */
const TIMESTAMP = '2025-01-15T09:30:00.000Z';

/** A `$ref` to one synthetic schema component. */
const reference = (name) => ({ $ref: `#/components/schemas/${name}` });

/**
 * One synthetic contract, read into facts exactly as the real artifact is.
 *
 * The document carries only what `extractContractFacts` requires of any artifact — one path mapping
 * with one operation, one error-code map and one declared schema — so a case here proves the
 * matcher's own rules rather than a second description of the approved contract. A case that needs
 * its own operation names it and replaces this one.
 */
function syntheticFacts({ schemas = {}, paths = {}, errorCodes = { invalid_request: 400 } } = {}) {
  return extractContractFacts({
    openapi: '3.1.0',
    info: { title: 'synthetic response matcher fixture', version: '0.1.0' },
    paths: {
      '/v1/synthetic': {
        get: {
          operationId: 'readSynthetic',
          responses: {
            '200': {
              description: 'one benign synthetic answer',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/SyntheticUuid' } } },
            },
          },
        },
      },
      ...paths,
    },
    'x-teekirol-error-code-status': errorCodes,
    components: { schemas: { SyntheticUuid: { type: 'string', pattern: '^[0-9a-f-]+$' }, ...schemas } },
  });
}

/** Every way one benign value departs from one declared node of a synthetic contract. */
function findingsOf(schemas, value, node, options) {
  return contractShapeIssues(syntheticFacts({ schemas }), value, node, 'body', options);
}

// -------------------------------------------------------------- declared JSON type membership

describe('membership in the declared JSON type union', () => {
  const schemas = { Uuid: { type: 'string', pattern: '^[0-9a-f-]+$' } };
  const nullableUuid = { anyOf: [reference('Uuid'), { type: 'null' }] };

  test('a nullable union accepts its own type and null, and refuses another type', () => {
    assert.deepEqual(findingsOf(schemas, UUID_V4, nullableUuid), []);
    assert.deepEqual(findingsOf(schemas, null, nullableUuid), []);
    const wrong = findingsOf(schemas, 7, nullableUuid);
    assert.equal(wrong.length, 1);
    assert.match(wrong[0], /^body is an integer where the artifact declares string/u);
  });

  test('a null-only branch accepts only null', () => {
    const nullOnly = { type: 'null' };
    assert.deepEqual(findingsOf(schemas, null, nullOnly), []);
    for (const wrong of ['null', 0, false, {}, []]) {
      const issues = findingsOf(schemas, wrong, nullOnly);
      assert.equal(issues.length, 1, `a null-only branch accepted ${JSON.stringify(wrong)}`);
      assert.match(issues[0], /^body is .* where the artifact declares null$/u);
    }
  });

  test('a declared union of string and object refuses an array and a number', () => {
    const both = { type: ['string', 'object'] };
    assert.deepEqual(findingsOf(schemas, 'text', both), []);
    assert.deepEqual(findingsOf(schemas, { named: true }, both), []);
    assert.equal(findingsOf(schemas, ['text'], both).length, 1);
    assert.equal(findingsOf(schemas, 3, both).length, 1);
    assert.equal(findingsOf(schemas, null, both).length, 1);
  });

  test('a nullable object or array applies its members only to the type that matched', () => {
    const nullableObject = {
      type: ['object', 'null'],
      required: ['name'],
      properties: { name: { type: 'string' } },
    };
    assert.deepEqual(findingsOf({}, null, nullableObject), []);
    assert.deepEqual(findingsOf({}, { name: 'value' }, nullableObject), []);
    const missing = findingsOf({}, {}, nullableObject);
    assert.equal(missing.length, 1);
    assert.match(missing[0], /^body misses name$/u);
    assert.match(findingsOf({}, { name: 1 }, nullableObject)[0], /^body\.name is an integer/u);

    const nullableArray = { type: ['array', 'null'], items: { type: 'string' } };
    assert.deepEqual(findingsOf({}, null, nullableArray), []);
    assert.deepEqual(findingsOf({}, ['one', 'two'], nullableArray), []);
    const wrongItem = findingsOf({}, ['one', 2], nullableArray);
    assert.equal(wrongItem.length, 1);
    assert.match(wrongItem[0], /^body\[1\] is an integer/u);

    // A nullable member that closes itself holds the null end by nothing but its own type.
    const nullableClosed = {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: { name: { type: 'string' } },
    };
    assert.deepEqual(findingsOf({}, null, nullableClosed), []);
    assert.deepEqual(findingsOf({}, { name: 'value' }, nullableClosed), []);
    assert.equal(findingsOf({}, { name: 'value', extra: 1 }, nullableClosed).length, 1);
  });

  test('an array is never an object, and every item is walked', () => {
    const list = { type: 'array', items: { type: 'string' } };
    assert.deepEqual(findingsOf(schemas, ['one', 'two'], list), []);
    const asObject = findingsOf(schemas, { 0: 'one' }, list);
    assert.equal(asObject.length, 1);
    assert.match(asObject[0], /is an object where the artifact declares array/u);
    const wrongItem = findingsOf(schemas, ['one', 2], list);
    assert.equal(wrongItem.length, 1);
    assert.match(wrongItem[0], /^body\[1\] is an integer/u);
  });

  test('an integer branch accepts an integral finite number only', () => {
    const integer = { type: 'integer' };
    assert.deepEqual(findingsOf(schemas, 3, integer), []);
    assert.deepEqual(findingsOf(schemas, 0, integer), []);
    for (const wrong of [3.5, '3', true, null, []]) {
      assert.equal(findingsOf(schemas, wrong, integer).length, 1, `an integer accepted ${JSON.stringify(wrong)}`);
    }
  });

  test('a number branch accepts a fraction, refuses a non-finite value, and admits an integer', () => {
    const number = { type: 'number' };
    assert.deepEqual(findingsOf(schemas, 1.5, number), []);
    assert.deepEqual(findingsOf(schemas, 2, number), []);
    assert.match(findingsOf(schemas, Number.NaN, number)[0], /is not a JSON value/u);
    assert.match(findingsOf(schemas, Number.POSITIVE_INFINITY, number)[0], /is not a JSON value/u);
  });

  test('a boolean branch accepts only booleans', () => {
    const boolean = { type: 'boolean' };
    assert.deepEqual(findingsOf(schemas, true, boolean), []);
    assert.deepEqual(findingsOf(schemas, false, boolean), []);
    for (const wrong of [0, 'true', null, {}]) {
      assert.equal(findingsOf(schemas, wrong, boolean).length, 1, `a boolean accepted ${JSON.stringify(wrong)}`);
    }
  });

  test('a value no JSON document can carry is a finding of its own', () => {
    assert.match(findingsOf(schemas, undefined, { type: 'object' })[0], /is not a JSON value/u);
    assert.match(findingsOf(schemas, () => true, { type: 'string' })[0], /is not a JSON value/u);
    assert.match(findingsOf(schemas, undefined, { anyOf: [{ type: 'null' }] })[0], /is not a JSON value/u);
  });
});

// ------------------------------------------------ the constraints of the value that arrived

describe('the constraints applicable to the value that arrived', () => {
  test('enum and const hold for null and for every scalar', () => {
    const nullableEnum = { enum: [null, 'answerable'] };
    assert.deepEqual(findingsOf({}, null, nullableEnum), []);
    assert.deepEqual(findingsOf({}, 'answerable', nullableEnum), []);
    assert.equal(findingsOf({}, 'issuing', nullableEnum).length, 1);
    assert.equal(findingsOf({}, 0, nullableEnum).length, 1);
    const nullConst = { const: null };
    assert.deepEqual(findingsOf({}, null, nullConst), []);
    assert.equal(findingsOf({}, 'x', nullConst).length, 1);
    const acceptedConst = { type: 'string', const: 'accepted' };
    assert.deepEqual(findingsOf({}, 'accepted', acceptedConst), []);
    assert.equal(findingsOf({}, 'declined', acceptedConst).length, 1);
  });

  test('required names and closure hold a declared object at its own members', () => {
    const schemas = { Inner: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } };
    const outer = {
      type: 'object',
      required: ['inner'],
      properties: { inner: reference('Inner') },
    };
    assert.deepEqual(findingsOf(schemas, { inner: { name: 'value' } }, outer), []);
    assert.match(findingsOf(schemas, {}, outer)[0], /^body misses inner$/u);
    assert.match(findingsOf(schemas, { inner: {} }, outer)[0], /^body\.inner misses name$/u);
    assert.match(
      findingsOf(schemas, { inner: {}, extra: 1 }, outer)[0],
      /^body carries a member the artifact does not declare$/u,
    );
    assert.match(findingsOf(schemas, { inner: {}, extra: 1 }, outer, { closed: false })[0], /misses name/u);
    assert.equal(findingsOf(schemas, { inner: {}, extra: 1 }, outer, { closed: false }).length, 1);
  });

  test('an object that closes itself with no members declares it carries none', () => {
    const closed = { type: 'object', additionalProperties: false };
    assert.deepEqual(findingsOf({}, {}, closed), []);
    const one = findingsOf({}, { extra: 1 }, closed);
    assert.equal(one.length, 1);
    assert.match(one[0], /^body carries a member the artifact does not declare$/u);
    // The same node still admits its own declared member, and null keeps its own type union.
    const named = { type: ['object', 'null'], additionalProperties: false, properties: { name: { type: 'string' } } };
    assert.deepEqual(findingsOf({}, null, named), []);
    assert.deepEqual(findingsOf({}, { name: 'value' }, named), []);
    // A bare object type with neither members nor closure constrains no more than being an object.
    assert.deepEqual(findingsOf({}, { anything: 1 }, { type: 'object' }), []);
  });

  test('an undeclared member is named by a fixed sentence, never by the received key', () => {
    const unknownKey = 'RECEIVED-KEY-THAT-MUST-NOT-BE-PRINTED';
    const closed = { type: 'object', additionalProperties: false };
    const issues = findingsOf({}, { [unknownKey]: 'text' }, closed);
    assert.equal(issues.length, 1);
    assert.ok(!issues[0].includes(unknownKey), issues[0]);
    assert.ok(!issues[0].includes('text'), issues[0]);
    // The declared shape's own closure says the same thing at a node that states its members.
    const named = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
    const namedIssues = findingsOf({}, { name: 'value', [unknownKey]: 'text' }, named);
    assert.equal(namedIssues.length, 1);
    assert.match(namedIssues[0], /^body carries a member the artifact does not declare$/u);
    assert.ok(!namedIssues[0].includes(unknownKey), namedIssues[0]);
  });

  test('pattern, minLength and maxLength hold a string in code points', () => {
    const bounded = { type: 'string', pattern: '^[a-z]+$', minLength: 2, maxLength: 3 };
    assert.deepEqual(findingsOf({}, 'ab', bounded), []);
    assert.match(findingsOf({}, '', bounded)[0], /is shorter than the declared 2 characters/u);
    assert.match(findingsOf({}, 'AB', bounded)[0], /does not match the declared pattern/u);
    assert.match(findingsOf({}, 'abcd', bounded)[0], /is longer than the declared 3 characters/u);
    // One astral scalar is one code point, so it is too short for two and short enough for two.
    assert.match(findingsOf({}, '𝒳', { type: 'string', minLength: 2 })[0], /shorter than the declared 2 characters/u);
    assert.deepEqual(findingsOf({}, '𝒳', { type: 'string', minLength: 1, maxLength: 1 }), []);
    // The artifact's own nonempty `Cursor`: an empty string is a departure, one scalar is not.
    assert.equal(findingsOf({}, '', { type: 'string', minLength: 1 }).length, 1);
    assert.deepEqual(findingsOf({}, 'v1.cursor', { type: 'string', minLength: 1 }), []);
  });

  test('a declared numeric bound holds the number it applies to', () => {
    const nonNegative = { type: 'integer', minimum: 0 };
    assert.deepEqual(findingsOf({}, 0, nonNegative), []);
    assert.deepEqual(findingsOf({}, 30, nonNegative), []);
    assert.match(findingsOf({}, -1, nonNegative)[0], /below the declared minimum 0/u);
    assert.match(findingsOf({}, 4, { type: 'integer', maximum: 3 })[0], /above the declared maximum 3/u);
  });

  test('the findings are bounded, and their text carries no received value', () => {
    const many = Array.from({ length: 40 }, (_, index) => index);
    const bounded = findingsOf({}, many, { type: 'array', items: { type: 'string' } });
    assert.ok(bounded.length <= 24, `one walk reported ${bounded.length} findings`);
    assert.match(bounded[bounded.length - 1], /has more departures than this bound reports$/u);
    // A value nobody should ever find in a log is not repeated by the finding that names it.
    const secret = 'SECRET-CURSOR-VALUE-0001';
    const one = findingsOf({}, secret, { type: 'string', pattern: '^v1\\.', minLength: 64 });
    assert.ok(one.length > 0);
    for (const issue of one) assert.ok(!issue.includes(secret), issue);
    const nested = findingsOf({}, { nextCursor: secret }, { type: 'object', properties: { nextCursor: { type: 'integer' } } });
    assert.ok(nested.length > 0);
    for (const issue of nested) assert.ok(!issue.includes(secret), issue);
  });
});

// --------------------------------------------------------------------------------- composition

describe('composition of the declared schema', () => {
  const schemas = {
    Envelope: {
      type: 'object',
      additionalProperties: false,
      required: ['error'],
      properties: { error: { type: 'object', required: ['code'], properties: { code: { type: 'string' } } } },
    },
  };

  test('an intersection holds only when every branch holds, and the first branch owns closure', () => {
    const intersection = {
      allOf: [
        reference('Envelope'),
        { type: 'object', properties: { error: { type: 'object', properties: { code: { enum: ['invalid_request'] } } } } },
      ],
    };
    assert.deepEqual(findingsOf(schemas, { error: { code: 'invalid_request' } }, intersection), []);
    // The later branch constrains the code without naming the envelope's own members.
    assert.match(findingsOf(schemas, { error: { code: 'not_found' } }, intersection)[0], /not one of the declared values/u);
    // The first branch is still the closed shape, so an undeclared member is a finding.
    assert.match(
      findingsOf(schemas, { error: { code: 'invalid_request' }, extra: true }, intersection)[0],
      /carries a member the artifact does not declare/u,
    );
  });

  test('an intersection keeps the sibling constraints of the node it sits in', () => {
    const records = {
      Record: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' }, version: { type: 'number' } },
      },
    };
    const composed = {
      allOf: [reference('Record')],
      required: ['version'],
      properties: { version: { type: 'integer', minimum: 1 } },
    };
    assert.deepEqual(findingsOf(records, { name: 'value', version: 2 }, composed), []);
    // A sibling `required` still holds beside the intersection.
    const missingVersion = findingsOf(records, { name: 'value' }, composed);
    assert.equal(missingVersion.length, 1);
    assert.match(missingVersion[0], /^body misses version$/u);
    // A sibling declared member is walked through its own node, not skipped with the intersection.
    assert.match(
      findingsOf(records, { name: 'value', version: 0 }, composed)[0],
      /body\.version is below the declared minimum 1/u,
    );
    // The first branch still owns closure, and a later branch is never read as a closed shape.
    assert.match(
      findingsOf(records, { name: 'value', version: 2, extra: true }, composed)[0],
      /body carries a member the artifact does not declare/u,
    );
    // A sibling type, pattern, enum and const are enforced too.
    const typed = { allOf: [{ type: 'string' }], type: 'string', pattern: '^v1[.]', minLength: 4 };
    assert.deepEqual(findingsOf({}, 'v1.cursor', typed), []);
    assert.match(findingsOf({}, 'v2.cursor', typed)[0], /does not match the declared pattern/u);
    assert.match(findingsOf({}, 'v1.', typed)[0], /shorter than the declared 4 characters/u);
    const enumerated = { allOf: [{ type: 'string' }], enum: ['accepted', 'declined'] };
    assert.deepEqual(findingsOf({}, 'accepted', enumerated), []);
    assert.match(findingsOf({}, 'issuing', enumerated)[0], /not one of the declared values/u);
    assert.deepEqual(findingsOf({}, 'accepted', { allOf: [{ type: 'string' }], const: 'accepted' }), []);
    assert.match(
      findingsOf({}, 'declined', { allOf: [{ type: 'string' }], const: 'accepted' })[0],
      /not the declared constant/u,
    );
    // A node that is nothing but an intersection still reports each departure once.
    const solitary = { allOf: [{ type: 'object', required: ['name'] }, { type: 'object', properties: {} }] };
    const solitaryMissing = findingsOf({}, {}, solitary);
    assert.equal(solitaryMissing.length, 1);
    assert.match(solitaryMissing[0], /^body misses name$/u);
  });

  test('an intersection with a scalar value keeps its finite bounds and refuses a non-finite number', () => {
    const bounded = { allOf: [{ type: 'number' }], minimum: 1, maximum: 3 };
    assert.deepEqual(findingsOf({}, 2, bounded), []);
    assert.deepEqual(findingsOf({}, 1.5, bounded), []);
    assert.match(findingsOf({}, 0.5, bounded)[0], /below the declared minimum 1/u);
    assert.match(findingsOf({}, 4, bounded)[0], /above the declared maximum 3/u);
    assert.match(findingsOf({}, Number.POSITIVE_INFINITY, bounded)[0], /is not a JSON value/u);
    assert.match(findingsOf({}, Number.NaN, bounded)[0], /is not a JSON value/u);
    // A later branch that states `additionalProperties: false` closes itself, and that is a
    // constraint like any other, while the first branch keeps the closure it already owns.
    const laterClosed = {
      allOf: [
        reference('Envelope'),
        { type: 'object', additionalProperties: false, properties: { error: { type: 'object' } } },
      ],
    };
    assert.deepEqual(findingsOf(schemas, { error: { code: 'invalid_request' } }, laterClosed), []);
    assert.match(
      findingsOf(schemas, { error: { code: 'invalid_request' }, extra: true }, laterClosed)[0],
      /carries a member the artifact does not declare/u,
    );
  });

  test('an alternative holds only when one branch holds completely', () => {
    const alternative = {
      anyOf: [
        { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
        { type: 'integer' },
      ],
    };
    assert.deepEqual(findingsOf({}, { name: 'value' }, alternative), []);
    assert.deepEqual(findingsOf({}, 4, alternative), []);
    // An object that overlaps the first branch but does not complete it is not a pass.
    assert.match(findingsOf({}, {}, alternative)[0], /misses name/u);
    assert.match(findingsOf({}, { name: 4 }, alternative)[0], /is an integer where the artifact declares string/u);
    assert.match(findingsOf({}, 'value', alternative)[0], /is a string where the artifact declares object/u);
  });

  test('an operation-local error envelope admits its own code and refuses another route\'s', () => {
    const envelope = syntheticFacts({
      schemas: {
        ErrorCode: { type: 'string', enum: ['invalid_request', 'invalid_cursor', 'not_found'] },
        ErrorBody: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'requestId'],
          properties: { code: reference('ErrorCode'), requestId: reference('SyntheticUuid') },
        },
        ErrorEnvelope: {
          type: 'object',
          additionalProperties: false,
          required: ['error'],
          properties: { error: reference('ErrorBody') },
        },
        SyntheticPage: {
          type: 'object',
          required: ['nextCursor'],
          properties: { nextCursor: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] } },
        },
      },
      errorCodes: { invalid_request: 400, invalid_cursor: 400, not_found: 404 },
      paths: {
        '/v1/synthetic': {
          get: {
            operationId: 'readSynthetic',
            responses: {
              '200': {
                description: 'a page',
                headers: { 'Cache-Control': { required: true }, 'X-Request-Id': { required: false } },
                content: { 'application/json': { schema: reference('SyntheticPage') } },
              },
              '400': {
                description: 'one route-local refusal',
                headers: { 'Cache-Control': { required: true } },
                content: {
                  'application/json': {
                    schema: {
                      allOf: [
                        reference('ErrorEnvelope'),
                        {
                          type: 'object',
                          properties: {
                            error: { type: 'object', properties: { code: { enum: ['invalid_cursor'] } } },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const page = declaredAnswer(envelope, 'readSynthetic', { status: 200 });
    const refusal = declaredAnswer(envelope, 'readSynthetic', { code: 'invalid_cursor' });
    assert.ok(page !== null && refusal !== null);
    assert.equal(refusal.status, 400);
    assert.deepEqual(requiredHeaderNames(page), ['Cache-Control']);
    assert.equal(declaredAnswer(envelope, 'readSynthetic', { code: 'not_found' }), null);

    const benign = { error: { code: 'invalid_cursor', requestId: UUID_SERVER } };
    assert.deepEqual(contractShapeIssues(envelope, benign, refusal.schema), []);
    // A code the artifact declares globally, but this operation does not, is a finding here.
    assert.match(
      contractShapeIssues(envelope, { error: { code: 'not_found', requestId: UUID_SERVER } }, refusal.schema)[0],
      /not one of the declared values/u,
    );
    assert.match(
      contractShapeIssues(envelope, { error: { code: 'invalid_cursor' } }, refusal.schema)[0],
      /misses requestId/u,
    );
    assert.match(
      contractShapeIssues(envelope, { error: { code: 'invalid_cursor', requestId: 'not-a-uuid' } }, refusal.schema)[0],
      /does not match the declared pattern/u,
    );
    assert.match(
      contractShapeIssues(envelope, { error: { code: 'invalid_cursor', requestId: UUID_SERVER }, extra: 1 }, refusal.schema)[0],
      /carries a member the artifact does not declare/u,
    );
    assert.match(
      contractShapeIssues(
        envelope,
        { error: { code: 'invalid_cursor', requestId: UUID_SERVER, detail: 'text' } },
        refusal.schema,
      )[0],
      /carries a member the artifact does not declare/u,
    );
    assert.deepEqual(contractShapeIssues(envelope, { nextCursor: null }, page.schema), []);
    assert.match(
      contractShapeIssues(envelope, { nextCursor: '' }, page.schema)[0],
      /shorter than the declared 1 characters/u,
    );
    assert.match(contractShapeIssues(envelope, {}, page.schema)[0], /misses nextCursor/u);
  });
});

// ------------------------------------------------------- the artifact the installation ships

/** The two inputs the installed half needs, or the sentence that says which one is missing. */
function installedPrerequisiteIssues() {
  const missing = ['CONVERSATIONS_HTTP_CONSUMER_DIR', 'CONVERSATIONS_HTTP_PYTHON'].filter(
    (name) => (process.env[name]?.trim() ?? '') === '',
  );
  if (missing.length === 0) return null;
  return `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set: the external installation that supplies the artifact is not available to this unit`;
}

/**
 * The installed artifact's own facts, read the way both mounted drivers read them.
 *
 * The installation is resolved inside the consumer project's own `node_modules` and its artifact is
 * proved byte for byte the checked-in candidate before a single fact is taken from it; the
 * interpreter that loads it is the one this group already requires. There is no fallback to the
 * checkout's copy.
 */
function readInstalledContract() {
  const installation = resolveInstalledContractArtifact({
    consumerDir: process.env.CONVERSATIONS_HTTP_CONSUMER_DIR?.trim() ?? '',
    repositoryRoot: ROOT,
    candidatePath: CANDIDATE_ARTIFACT,
  });
  assert.equal(installation.digest, installation.candidateDigest);
  return readContractArtifact({
    path: installation.artifactPath,
    interpreter: process.env.CONVERSATIONS_HTTP_PYTHON?.trim() ?? '',
  });
}

/** The installed half runs when both of its inputs are set, and says which one is missing otherwise. */
const INSTALLED_OPTIONS = installedPrerequisiteIssues() === null ? {} : { skip: installedPrerequisiteIssues() };

describe('the installed v1 artifact\'s own response schemas', INSTALLED_OPTIONS, () => {
  /** The installed artifact's facts, loaded once from the external installation. */
  let contract = null;

  before(() => {
    contract = readInstalledContract();
  });

  /** One declared answer of one operation, asserted present before it is walked. */
  function declared(operationId, expected) {
    const answer = declaredAnswer(contract, operationId, expected);
    assert.ok(answer !== null, `${operationId} declares no such answer`);
    assert.ok(answer.schema !== null, `${operationId} declares no body schema for that answer`);
    return answer;
  }

  /** The declared success of one operation, and every way one benign body departs from it. */
  function pageIssues(body) {
    return contractShapeIssues(contract, body, declared('listMessages', { status: 200 }).schema);
  }

  /** The declared State of one operation, and every way one benign body departs from it. */
  function stateIssues(body) {
    return contractShapeIssues(contract, body, declared('getConversation', { status: 200 }).schema);
  }

  /** One complete, benign State body whose three nullable members are given. */
  function state({ challenge = null, retrySubmissionId = null, handoff = null } = {}) {
    return {
      conversationId: UUID_V4,
      createdAt: TIMESTAMP,
      access: 'verified',
      verificationState: 'verified',
      challenge,
      retrySubmissionId,
      handoff,
    };
  }

  test('Page.nextCursor holds its null end, its cursor and nothing else', () => {
    assert.deepEqual(pageIssues({ messages: [], nextCursor: null }), []);
    assert.deepEqual(pageIssues({ messages: [], nextCursor: 'v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU' }), []);
    // An empty cursor is a departure: the artifact declares a nonempty one.
    assert.match(pageIssues({ messages: [], nextCursor: '' })[0], /body\.nextCursor is shorter than the declared 1 characters/u);
    // A wrong scalar, an object and an array are each refused by the declared union.
    assert.match(pageIssues({ messages: [], nextCursor: 7 })[0], /body\.nextCursor is an integer where the artifact declares string/u);
    assert.match(pageIssues({ messages: [], nextCursor: { offset: 1 } })[0], /body\.nextCursor is an object/u);
    assert.match(pageIssues({ messages: [], nextCursor: [] })[0], /body\.nextCursor is an array/u);
    // A missing required nullable property is still required.
    assert.match(pageIssues({ messages: [] })[0], /body misses nextCursor/u);
    // A malformed member of the page's own array is named where it sits.
    assert.match(
      pageIssues({ messages: [{ messageId: UUID_SERVER, role: 'user', createdAt: TIMESTAMP, text: 'x' }], nextCursor: null })[0],
      /body\.messages\[0\]\.role is not one of the declared values/u,
    );
    assert.match(
      pageIssues({ messages: [{ messageId: UUID_SERVER, role: 'customer', createdAt: TIMESTAMP }], nextCursor: null })[0],
      /body\.messages\[0\] misses text/u,
    );
    assert.match(
      pageIssues({ messages: [], nextCursor: null, extra: 1 })[0],
      /body carries a member the artifact does not declare/u,
    );
  });

  test('State.challenge holds its legitimate null and its legitimate challenge', () => {
    assert.deepEqual(stateIssues(state()), []);
    assert.deepEqual(
      stateIssues(state({ challenge: { challengeId: UUID_V4, expiresAt: TIMESTAMP } })),
      [],
    );
    assert.match(stateIssues(state({ challenge: 'answerable' }))[0], /body\.challenge is a string where the artifact declares object/u);
    assert.match(stateIssues(state({ challenge: [UUID_V4] }))[0], /body\.challenge is an array/u);
    assert.match(stateIssues(state({ challenge: {} }))[0], /body\.challenge misses challengeId/u);
    assert.match(
      stateIssues(state({ challenge: { challengeId: UUID_V4 } }))[0],
      /body\.challenge misses expiresAt/u,
    );
    assert.match(
      stateIssues(state({ challenge: { challengeId: 'not-a-uuid', expiresAt: TIMESTAMP } }))[0],
      /body\.challenge\.challengeId does not match the declared pattern/u,
    );
  });

  test('State.retrySubmissionId holds its legitimate null and its legitimate identifier', () => {
    assert.deepEqual(stateIssues(state()), []);
    assert.deepEqual(stateIssues(state({ retrySubmissionId: UUID_V4 })), []);
    assert.match(stateIssues(state({ retrySubmissionId: 5 }))[0], /body\.retrySubmissionId is an integer where the artifact declares string/u);
    assert.match(stateIssues(state({ retrySubmissionId: { id: UUID_V4 } }))[0], /body\.retrySubmissionId is an object/u);
    assert.match(
      stateIssues(state({ retrySubmissionId: 'not-a-uuid' }))[0],
      /body\.retrySubmissionId does not match the declared pattern/u,
    );
  });

  test('State.handoff holds its legitimate null, its status and its closed enum', () => {
    assert.deepEqual(stateIssues(state()), []);
    assert.deepEqual(stateIssues(state({ handoff: { status: 'requested' } })), []);
    for (const status of ['accepted', 'in_progress', 'completed', 'cancelled']) {
      assert.deepEqual(stateIssues(state({ handoff: { status } })), []);
    }
    assert.match(stateIssues(state({ handoff: { status: 'open' } }))[0], /body\.handoff\.status is not one of the declared values/u);
    assert.match(stateIssues(state({ handoff: { status: 3 } }))[0], /body\.handoff\.status is an integer where the artifact declares string/u);
    assert.match(stateIssues(state({ handoff: {} }))[0], /body\.handoff misses status/u);
    assert.match(stateIssues(state({ handoff: 'requested' }))[0], /body\.handoff is a string where the artifact declares object/u);
    assert.match(stateIssues(state({ handoff: [] }))[0], /body\.handoff is an array/u);
  });

  test('a required nullable property that is absent, rather than null, is a finding', () => {
    const absent = state();
    delete absent.handoff;
    assert.match(stateIssues(absent)[0], /body misses handoff/u);
    const absentRetry = state();
    delete absentRetry.retrySubmissionId;
    assert.match(stateIssues(absentRetry)[0], /body misses retrySubmissionId/u);
    const absentChallenge = state();
    delete absentChallenge.challenge;
    assert.match(stateIssues(absentChallenge)[0], /body misses challenge/u);
    // The State's own invalid enum and a wrong scalar keep their findings beside those.
    assert.match(stateIssues({ ...state(), access: 'open' })[0], /body\.access is not one of the declared values/u);
    assert.match(stateIssues({ ...state(), verificationState: 1 })[0], /body\.verificationState is an integer/u);
  });

  test('the installed artifact\'s refusal envelope is closed and operation-local', () => {
    const envelope = (operationId, code) => {
      const answer = declared(operationId, { code });
      assert.ok(answer.schema !== null);
      return answer.schema;
    };
    const cursorRefusal = envelope('listMessages', 'invalid_cursor');
    const benign = { error: { code: 'invalid_cursor', requestId: UUID_SERVER } };
    assert.deepEqual(contractShapeIssues(contract, benign, cursorRefusal), []);
    assert.deepEqual(
      contractShapeIssues(contract, { error: { code: 'invalid_request', requestId: UUID_SERVER } }, cursorRefusal),
      [],
    );
    // `not_found` is a code the artifact declares, but not for this response of this operation.
    assert.match(
      contractShapeIssues(contract, { error: { code: 'not_found', requestId: UUID_SERVER } }, cursorRefusal)[0],
      /not one of the declared values/u,
    );
    // The envelope is closed at both levels and requires both of its names.
    assert.match(contractShapeIssues(contract, { error: { code: 'invalid_cursor' } }, cursorRefusal)[0], /misses requestId/u);
    assert.match(
      contractShapeIssues(contract, { error: { code: 'invalid_cursor', requestId: UUID_SERVER }, extra: 1 }, cursorRefusal)[0],
      /carries a member the artifact does not declare/u,
    );
    assert.match(
      contractShapeIssues(
        contract,
        { error: { code: 'invalid_cursor', requestId: UUID_SERVER, message: 'text' } },
        cursorRefusal,
      )[0],
      /carries a member the artifact does not declare/u,
    );
    assert.match(
      contractShapeIssues(contract, { error: { code: 'invalid_cursor', requestId: 'not-a-uuid' } }, cursorRefusal)[0],
      /does not match the declared pattern/u,
    );
    // A different operation's refusal keeps its own allowed code set.
    const stateRefusal = declared('getConversation', { code: 'invalid_request' });
    assert.ok(stateRefusal.schema !== null);
    assert.deepEqual(
      contractShapeIssues(contract, { error: { code: 'invalid_request', requestId: UUID_SERVER } }, stateRefusal.schema),
      [],
    );
    assert.match(
      contractShapeIssues(contract, { error: { code: 'invalid_cursor', requestId: UUID_SERVER } }, stateRefusal.schema)[0],
      /not one of the declared values/u,
    );
  });

  test('the installed artifact requires the two headers every declared answer carries', () => {
    for (const [operationId, expected] of [
      ['listMessages', { status: 200 }],
      ['getConversation', { status: 200 }],
      ['listMessages', { code: 'invalid_cursor' }],
    ]) {
      const answer = declared(operationId, expected);
      assert.deepEqual(requiredHeaderNames(answer), ['Cache-Control', 'X-Request-Id'], operationId);
    }
  });
});
