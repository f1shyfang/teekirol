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
