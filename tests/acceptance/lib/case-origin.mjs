/**
 * Case origin for the synthetic acceptance fixtures.
 *
 * The parent suites insert `ServiceCase` rows directly with Prisma, so they have to state the
 * origin explicitly: the migrated database refuses to commit a case whose origin row is missing,
 * and it refuses a booking proposal, confirmation, approval or operation whose case is not a
 * proven `legacy_booking` case. These helpers write both rows in one transaction, which is what a
 * real writer does.
 *
 * Nothing here is a production path: the fixtures are synthetic, the reference is the fixture's
 * own name and no address, text or proof is recorded.
 */

/** The writer generation this repository's code ships. The database refuses anything lower. */
export const WRITER_GENERATION = 2;

const CAPABILITY_BY_ORIGIN = Object.freeze({
  conversations_v1: 'read_and_handoff',
  legacy_web_chat: 'legacy_booking',
  legacy_channel: 'read_only',
});

/**
 * The Prisma create payload for one case origin.
 *
 * @param {object} input
 * @param {string} input.companyId
 * @param {string} input.caseId
 * @param {'conversations_v1' | 'legacy_web_chat' | 'legacy_channel'} [input.origin]
 * @param {'read_and_handoff' | 'legacy_booking' | 'read_only'} [input.capability]
 * @param {Date | string} [input.at]
 * @param {string} [input.reference]
 */
export function caseOriginData({ companyId, caseId, origin = 'legacy_web_chat', capability, at, reference }) {
  const classifiedAt = at === undefined ? new Date() : new Date(at);
  return {
    companyId,
    caseId,
    origin,
    capability: capability ?? CAPABILITY_BY_ORIGIN[origin],
    classification: 'proven',
    writerGeneration: WRITER_GENERATION,
    classifiedAt,
    updatedAt: classifiedAt,
    evidence: {
      // Nested under the origin, so the evidence takes its company and case from that relation.
      create: [
        {
          kind: 'writer_declaration',
          reference: reference ?? 'acceptance-fixture-writer',
        },
      ],
    },
  };
}

/**
 * The origin a fixture declares when it creates a case through the ordinary repository.
 *
 * `cases.insert` writes the case and its origin in one transaction, so a caller must say which
 * writer it is. A fixture is not a Conversations writer and books nothing, so it declares the
 * legacy web-chat origin the parent fixtures were written under: a proven case at the assisted
 * booking ceiling, proven by its own synthetic writer token. No address, text or proof is
 * recorded, and the reference is the fixture's name.
 *
 * @param {string} [reference]
 */
export function syntheticLegacyWriterOrigin(reference = 'acceptance-fixture-writer') {
  return {
    origin: 'legacy_web_chat',
    writerGeneration: WRITER_GENERATION,
    evidence: [{ kind: 'writer_declaration', reference }],
  };
}

/** Create one case and its origin together, as a writer's transaction would. */
export async function createCaseWithOrigin(client, data, options = {}) {
  return client.$transaction(async (tx) => {
    const created = await tx.serviceCase.create({ data });
    await tx.caseOriginRecord.create({
      data: caseOriginData({
        companyId: data.companyId,
        caseId: data.caseId,
        at: data.createdAt,
        ...options,
      }),
    });
    return created;
  });
}

/** Create several cases and their origins together. */
export async function createCasesWithOrigin(client, rows, options = {}) {
  return client.$transaction(async (tx) => {
    const created = await tx.serviceCase.createMany({ data: rows });
    for (const row of rows) {
      await tx.caseOriginRecord.create({
        data: caseOriginData({
          companyId: row.companyId,
          caseId: row.caseId,
          at: row.createdAt,
          ...options,
        }),
      });
    }
    return created;
  });
}
