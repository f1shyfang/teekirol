/**
 * PostgreSQL oracles and the leak scan.
 *
 * The database is the authority for case state, ownership, booking operations and the
 * coordination records: runs, tasks, consents, send intents, inbox events, evidence,
 * publications and audit rows. The rehearsal reads them directly instead of asking the API
 * what it did.
 *
 * One fixture is written here: a case in a second company, so "another tenant's operator"
 * and "another tenant's case" are real rows rather than an imagined id. It is created from a
 * copy of an existing case's enum values, is never used as an outcome oracle, and no
 * assertion result is ever written into the database.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { createCaseWithOrigin } from '../../lib/case-origin.mjs';
import { API_DIR, MERCHANT_SECRET, RELAY_SECRET, RUN, VERIFICATION_CODE } from './env.mjs';

const apiRequire = createRequire(join(API_DIR, 'package.json'));
const { PrismaClient } = apiRequire('@teekirol/db');

let client = null;

export function db() {
  if (client === null) client = new PrismaClient();
  return client;
}

export async function closeDb() {
  if (client !== null) {
    await client.$disconnect();
    client = null;
  }
}

/** True when the coordination migration has been applied to this database. */
export async function coordinationTablesPresent() {
  try {
    await db().coordinationRun.count();
    return true;
  } catch {
    return false;
  }
}

/** Row counts for one company's coordination records. */
export async function coordinationCounts(companyId) {
  const where = { where: { companyId } };
  const [runs, tasks, consents, deliveries, inbox, evidence, publications, audits] = await Promise.all([
    db().coordinationRun.count(where),
    db().coordinationTask.count(where),
    db().outreachConsent.count(where),
    db().outreachDelivery.count(where),
    db().outreachInboxEvent.count(where),
    db().outreachEvidence.count(where),
    db().outreachPublication.count(where),
    db().coordinationAuditEvent.count(where),
  ]);
  return { runs, tasks, consents, deliveries, inbox, evidence, publications, audits };
}

export async function runsForCase(companyId, caseId) {
  return db().coordinationRun.findMany({ where: { companyId, caseId }, orderBy: { createdAt: 'asc' } });
}

/** Every consent row of one case: a replayed request must not add a second proposal. */
export async function consentsForCase(companyId, caseId) {
  return db().outreachConsent.findMany({ where: { companyId, caseId }, orderBy: { proposedAt: 'asc' } });
}

export async function deliveryForCase(companyId, caseId) {
  return db().outreachDelivery.findFirst({ where: { companyId, caseId }, orderBy: { preparedAt: 'desc' } });
}

export async function deliveryBySendKey(companyId, sendKey) {
  return db().outreachDelivery.findFirst({ where: { companyId, sendKey } });
}

export async function evidenceForCase(companyId, caseId) {
  return db().outreachEvidence.findMany({ where: { companyId, caseId }, orderBy: { recordedAt: 'asc' } });
}

export async function publicationsForCase(companyId, caseId) {
  return db().outreachPublication.findMany({ where: { companyId, caseId }, orderBy: { publishedAt: 'asc' } });
}

export async function publicationForCase(companyId, caseId) {
  return db().outreachPublication.findFirst({ where: { companyId, caseId } });
}

export async function inboxEventsForCase(companyId, caseId) {
  const rows = await db().outreachEvidence.findMany({
    where: { companyId, caseId },
    select: { intentId: true },
  });
  const intentIds = [...new Set(rows.map((row) => row.intentId))];
  if (intentIds.length === 0) return [];
  return db().outreachInboxEvent.findMany({ where: { companyId, intentId: { in: intentIds } } });
}

/** Inbox events recorded for a company, whether or not a case can see them yet. */
export async function inboxEventCount(companyId) {
  return db().outreachInboxEvent.count({ where: { companyId } });
}

/**
 * One case's append-only coordination audit, oldest first.
 *
 * The audit is what an operator's release reads its cause from, and it outlives the evidence
 * and the send, so it is the record a review's own history has to be checked against: which
 * review was opened, for what, and whether a held answer was recorded as pending.
 */
export async function auditsForCase(companyId, caseId) {
  return db().coordinationAuditEvent.findMany({
    where: { companyId, caseId },
    orderBy: [{ occurredAt: 'asc' }, { eventId: 'asc' }],
  });
}

/** The whole coordination record of one case, for state checks and the leak scan. */
export async function coordinationForCase(companyId, caseId) {
  const consent = await db().outreachConsent.findFirst({
    where: { companyId, caseId },
    orderBy: { proposedAt: 'desc' },
  });
  const run = await db().coordinationRun.findFirst({
    where: { companyId, caseId },
    orderBy: { createdAt: 'desc' },
  });
  if (run === null) return { consent, run: null, delivery: null, evidence: [], publication: null };
  const [delivery, evidence, publication] = await Promise.all([
    db().outreachDelivery.findFirst({ where: { companyId, runId: run.runId } }),
    db().outreachEvidence.findMany({ where: { companyId, runId: run.runId }, orderBy: { recordedAt: 'asc' } }),
    db().outreachPublication.findFirst({ where: { companyId, runId: run.runId } }),
  ]);
  return { consent, run, delivery, evidence, publication };
}

export async function caseRow(companyId, caseId) {
  return db().serviceCase.findFirst({ where: { companyId, caseId } });
}

export async function bookingOperations(companyId, caseId) {
  return db().operation.findMany({ where: { companyId, caseId }, orderBy: { createdAt: 'asc' } });
}

export async function caseMessages(companyId, caseId) {
  return db().caseMessage.findMany({ where: { companyId, caseId }, orderBy: { createdAt: 'asc' } });
}

export async function outboundMessages(companyId, caseId) {
  return db().caseMessage.findMany({
    where: { companyId, caseId, direction: 'outbound' },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * A case in another company, for cross-tenant denial.
 *
 * Returns null when the database has no case to copy the enum values from; the caller then
 * records a failed check rather than inventing a row shape.
 */
export async function ensureForeignCase(sourceCompanyId) {
  const source = await db().serviceCase.findFirst({ where: { companyId: sourceCompanyId } });
  if (source === null) return null;

  const foreignCompanyId = randomUUID();
  const foreignCaseId = randomUUID();
  await db().company.create({
    data: { companyId: foreignCompanyId, name: `Foreign fixture company ${RUN}` },
  });
  await createCaseWithOrigin(db(), {
    caseId: foreignCaseId,
    companyId: foreignCompanyId,
    status: source.status,
    workflow: source.workflow,
    requestSummary: `Synthetic foreign-company case ${RUN}`,
    primaryChannel: source.primaryChannel,
    verificationId: randomUUID(),
    verificationStatus: source.verificationStatus,
    verificationExpiresAt: new Date(Date.now() + 3_600_000),
    lastStepId: `foreign-fixture-${RUN}`,
    lastStep: source.lastStep,
    lastStepRecordedAt: new Date(),
  });
  return { foreignCompanyId, foreignCaseId };
}

/**
 * Everything the customer or an operator could see, scanned for values that must never leave
 * the server: the callback secrets, the derived reply handles, the chat session id, the
 * verification answer, the customer's contact and the booking reference.
 */
export function leakedSentinels({ haystacks, sentinels }) {
  const leaks = [];
  for (const [source, text] of Object.entries(haystacks)) {
    const body = String(text ?? '');
    for (const [name, value] of Object.entries(sentinels)) {
      if (value === null || value === undefined || value === '') continue;
      if (body.includes(value)) leaks.push(`${name} appears in ${source}`);
    }
  }
  return leaks;
}

export function defaultSentinels(extra = {}) {
  return {
    'the relay secret': RELAY_SECRET,
    'the merchant secret': MERCHANT_SECRET,
    'the verification answer': VERIFICATION_CODE,
    ...extra,
  };
}
