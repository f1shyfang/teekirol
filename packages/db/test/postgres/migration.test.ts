/**
 * Migration evidence: the workflow engine tables and their records survive the
 * concierge case store migration unchanged.
 *
 * `scripts/verify-postgres.sh` applies the pre-existing migration, seeds a
 * workflow, an execution and two traces, and only then applies the new migration,
 * so this suite runs against a database that already had rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { env } from 'node:process';

import { PrismaClient } from '@prisma/client';

import { COMPANY_A, freshHarness, testDatabaseUrl } from '../support/harness.js';
import { nextUuid, pendingBookingOperation } from '../support/fixtures.js';
import { seedOpenBookingCase } from '../support/seed.js';

const EXPECTED_COLUMNS: Record<string, readonly string[]> = {
  Workflow: ['id', 'name', 'description', 'definition', 'createdAt', 'updatedAt'],
  Execution: [
    'id',
    'workflowId',
    'status',
    'definitionSnapshot',
    'input',
    'output',
    'error',
    'createdAt',
    'startedAt',
    'finishedAt',
  ],
  Trace: ['id', 'executionId', 'event', 'nodeId', 'data', 'createdAt'],
};

test('the pre-existing workflow, execution and trace tables are unchanged', async () => {
  const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  try {
    const rows = await prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('Workflow', 'Execution', 'Trace')
      ORDER BY table_name, ordinal_position
    `;
    for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
      const actual = rows.filter((row) => row.table_name === table).map((row) => row.column_name);
      assert.deepEqual(actual, [...expected], `${table} keeps exactly its original columns`);
    }
  } finally {
    await prisma.$disconnect();
  }
});

test('records written before the migration are still readable', async () => {
  const seededExecutionId = env.TEST_LEGACY_EXECUTION_ID;
  if (seededExecutionId === undefined) {
    // The standalone suite can run without the seeded rows; the script sets this.
    return;
  }
  const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  try {
    const execution = await prisma.execution.findUnique({ where: { id: seededExecutionId } });
    assert.ok(execution !== null, 'the seeded execution still exists');
    assert.equal(execution.status, 'SUCCEEDED');
    assert.deepEqual(execution.output, { booking: 'BK-88213', moved: true });

    const workflow = await prisma.workflow.findUnique({ where: { id: execution.workflowId } });
    assert.ok(workflow !== null, 'its workflow still exists');
    assert.deepEqual(workflow.definition, { steps: ['verify', 'quote', 'update'] });

    const traces = await prisma.trace.findMany({
      where: { executionId: seededExecutionId },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(traces.length, 2, 'both traces survive');
    assert.deepEqual(
      traces.map((trace) => trace.event),
      ['execution_started', 'execution_finished'],
    );
  } finally {
    await prisma.$disconnect();
  }
});

test('an operation links to execution history without altering the execution', async () => {
  const harness = await freshHarness();
  try {
    const workflowId = nextUuid();
    const executionId = nextUuid();
    await harness.prisma.workflow.create({
      data: {
        id: workflowId,
        name: 'booking-change',
        definition: { steps: ['verify', 'quote', 'update'] },
      },
    });
    await harness.prisma.execution.create({
      data: {
        id: executionId,
        workflowId,
        status: 'RUNNING',
        definitionSnapshot: { steps: ['verify', 'quote', 'update'] },
        output: { booking: 'BK-88213' },
      },
    });

    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.operations.create(operation);
      await scope.operations.linkExecution({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        executionId,
      });
    });

    const linked = await harness.prisma.operation.findUnique({
      where: { operationId: operation.operationId },
      select: { executionId: true },
    });
    assert.equal(linked?.executionId, executionId);

    const execution = await harness.prisma.execution.findUnique({ where: { id: executionId } });
    assert.equal(execution?.status, 'RUNNING', 'linking does not change the execution');
    assert.deepEqual(execution?.output, { booking: 'BK-88213' });

    // The foreign key is real: removing the execution detaches the operation.
    await harness.prisma.execution.delete({ where: { id: executionId } });
    const detached = await harness.prisma.operation.findUnique({
      where: { operationId: operation.operationId },
      select: { executionId: true },
    });
    assert.equal(detached?.executionId, null);
  } finally {
    await harness.close();
  }
});

/**
 * The continuation's two terminal states, as the *applied* database defines them.
 *
 * `completed` is the state a published held reply leaves behind, and it is only reachable because the
 * migration that adds it also restates the check constraint and the guard trigger that were created when
 * `queued`/`retired` were the only states. Reading the catalog is what proves the restatement really
 * replaced those definitions: a check that still named only the two old cases, or a trigger function that
 * still admitted only `queued -> retired`, would leave the new state unreachable however correct the enum
 * and the column were.
 */
test('the continuation check admits completed and keeps both earlier cases', async () => {
  const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  try {
    const constraints = await prisma.$queryRaw<{ conname: string; definition: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = '"ConversationContinuation"'::regclass
      ORDER BY conname
    `;
    const shape = constraints.find((row) => row.conname === 'ConversationContinuation_state_shape');
    assert.ok(shape !== undefined, 'the state shape check is still the one constraint that pairs states');
    // Every case the earlier definition held, and the one this release adds.
    assert.match(shape.definition, /'queued'::text/u);
    assert.match(shape.definition, /'retired'::text/u);
    assert.match(shape.definition, /'completed'::text/u);
    // The new instant is bounded like the old one: a turn cannot finish before it was queued.
    assert.ok(
      constraints.some((row) => row.conname === 'ConversationContinuation_completed_after_queue'),
      'completedAt is bounded by queuedAt',
    );

    const columns = await prisma.$queryRaw<{ column_name: string; is_nullable: string }[]>`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ConversationContinuation'
      ORDER BY ordinal_position
    `;
    assert.deepEqual(
      columns.map((row) => row.column_name),
      ['companyId', 'conversationId', 'clientMessageId', 'challengeAlias', 'caseId', 'state', 'queuedAt', 'retiredAt', 'completedAt'],
    );
    assert.equal(columns.at(-1)?.is_nullable, 'YES', 'a live row carries no finish instant');
  } finally {
    await prisma.$disconnect();
  }
});

test('the continuation guard admits both terminal moves and keeps each one terminal', async () => {
  const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  try {
    const functions = await prisma.$queryRaw<{ definition: string }[]>`
      SELECT pg_get_functiondef(p.oid) AS definition
      FROM pg_proc p
      WHERE p.proname = 'ConversationContinuation_guard'
    `;
    assert.equal(functions.length, 1, 'the guard is one function');
    const definition = functions[0]?.definition ?? '';
    // Both admissions, restated from the migration that this test reads back out of the catalog.
    assert.match(definition, /OLD\."state" = 'queued'[\s\S]*NEW\."state" = 'retired'/u);
    assert.match(definition, /OLD\."state" = 'queued'[\s\S]*NEW\."state" = 'completed'/u);
    assert.match(definition, /NEW\."completedAt" IS NOT NULL/u);
    assert.match(definition, /NEW\."retiredAt" IS NOT NULL/u);
    // The tuple and the retention rules of the earlier body survive the replacement.
    assert.match(definition, /never deleted/u);
    assert.match(definition, /keeps the tuple it was queued under/u);

    const triggers = await prisma.$queryRaw<{ tgname: string; proname: string }[]>`
      SELECT t.tgname, p.proname
      FROM pg_trigger t
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = '"ConversationContinuation"'::regclass AND NOT t.tgisinternal
    `;
    assert.deepEqual(
      triggers.map((row) => `${row.tgname}:${row.proname}`),
      ['ConversationProofContinuation_guard:ConversationContinuation_guard'],
      'the replaced function is the one the existing trigger still fires',
    );
  } finally {
    await prisma.$disconnect();
  }
});
