/**
 * Unit checks that need no database: contract plumbing, the one enum mapping, and
 * the error codes callers branch on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Prisma } from '@prisma/client';
import { actionKindSchema, deliveryIdSchema } from '@teekirol/shared-types';

import {
  ACTION_KIND_FROM_DB,
  ACTION_KIND_TO_DB,
  actionKindFromDb,
  actionKindToDb,
  parseContract,
  toDate,
  toIso,
  toDateOrNull,
  toIsoOrNull,
} from '../../src/contract.js';
import { assertCompany, type RepositoryContext } from '../../src/context.js';
import { ConciergePersistenceError, isConciergePersistenceError } from '../../src/errors.js';
import { translatePrismaError } from '../../src/prisma-errors.js';

function errorCode(error: unknown): string {
  return isConciergePersistenceError(error) ? error.code : 'not_a_persistence_error';
}

test('every contract action kind has exactly one database spelling and back', () => {
  for (const action of actionKindSchema.options) {
    const databaseValue = ACTION_KIND_TO_DB[action];
    assert.equal(actionKindToDb(action), databaseValue);
    assert.equal(actionKindFromDb(databaseValue), action);
  }
  assert.equal(
    Object.keys(ACTION_KIND_FROM_DB).length,
    actionKindSchema.options.length,
    'the reverse map covers the same vocabulary',
  );
  assert.deepEqual(Object.keys(ACTION_KIND_TO_DB).sort(), [...actionKindSchema.options].sort());
});

test('timestamps round-trip through the storage format', () => {
  const iso = '2026-03-04T02:20:00.000Z';
  assert.equal(toIso(toDate(iso)), iso);
  assert.equal(toIsoOrNull(null), null);
  assert.equal(toDateOrNull(undefined), null);
  assert.throws(
    () => toDate('not-a-date'),
    (error: unknown) => errorCode(error) === 'contract_violation',
  );
});

test('a document that breaks the contract is rejected, not coerced', () => {
  assert.equal(parseContract(deliveryIdSchema, 'wc-2026-03-04-0001', 'delivery id'), 'wc-2026-03-04-0001');
  assert.throws(
    () => parseContract(deliveryIdSchema, 'x', 'delivery id'),
    (error: unknown) => errorCode(error) === 'contract_violation',
  );
});

test('a repository call for another company never reaches the database', () => {
  const context = { companyId: '4f3d2c1b-0a99-4b88-8776-655443322110' } as unknown as RepositoryContext;
  assert.throws(
    () => assertCompany(context, '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d'),
    (error: unknown) => errorCode(error) === 'company_scope',
  );
  assert.throws(
    () => assertCompany(context, ''),
    (error: unknown) => errorCode(error) === 'company_scope',
  );
  assert.doesNotThrow(() => assertCompany(context, context.companyId));
});

test('driver failures become the codes a caller branches on', () => {
  const unique = new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: ['companyId', 'operationKey'] },
  });
  assert.throws(
    () => translatePrismaError(unique, 'operation key in use'),
    (error: unknown) => errorCode(error) === 'conflict',
  );

  const foreignKey = new Prisma.PrismaClientKnownRequestError('fk', {
    code: 'P2003',
    clientVersion: 'test',
    meta: { field_name: 'companyId_caseId_fkey' },
  });
  assert.throws(
    () => translatePrismaError(foreignKey, 'case missing'),
    (error: unknown) => errorCode(error) === 'contract_violation',
  );

  const missing = new Prisma.PrismaClientKnownRequestError('missing', {
    code: 'P2025',
    clientVersion: 'test',
  });
  assert.throws(
    () => translatePrismaError(missing, 'operation missing'),
    (error: unknown) => errorCode(error) === 'not_found',
  );

  const rawUnique = new Prisma.PrismaClientKnownRequestError('raw unique', {
    code: 'P2010',
    clientVersion: 'test',
    meta: { code: '23505' },
  });
  assert.throws(
    () => translatePrismaError(rawUnique, 'attempt already recorded'),
    (error: unknown) => errorCode(error) === 'conflict',
  );
});

test('persistence errors keep their code and details', () => {
  const error = new ConciergePersistenceError('claim_lost', 'the claim was taken', { operationId: 'x' });
  assert.equal(error.code, 'claim_lost');
  assert.equal(error.details.operationId, 'x');
  assert.equal(isConciergePersistenceError(error), true);
  assert.equal(isConciergePersistenceError(new Error('other')), false);
});
