import { randomUUID } from 'node:crypto';
import process from 'node:process';

import { PrismaClient } from '@prisma/client';

import {
  LayerRefusal,
  createLegacySanitationClient,
  projectLegacyIdentifiers,
  runSanitation,
  type SanitationProgress,
  LEGACY_ENTITIES,
} from './legacy-sanitation.js';
import type { LegacyEntityKind } from '@teekirol/guardrails';

/**
 * The fixture-only entry point for the legacy sanitation pass.
 *
 * It is deliberately hard to point at the wrong database:
 *
 * - the connection string comes from `TEEKIROL_LEGACY_SANITATION_DATABASE_URL`, never from the
 *   application's own `DATABASE_URL`, so a deployment cannot inherit it;
 * - the host must be a loopback address, because this tool is for a synthetic fixture dataset
 *   and there is no production rollout path;
 * - the database must carry the `--dataset` marker row, which only the fixture harness writes;
 * - the scope is one company and one table per batch, and every batch is bounded.
 *
 * The output is counters and a status word. It never prints a company, a row, a decision, an
 * identifier or a value, so a terminal transcript or a CI log is not a copy of the data.
 */

const ENTITY_ORDER: readonly LegacyEntityKind[] = [
  'case_message',
  'service_case',
  'handoff',
  'audit_event',
];

export interface Args {
  readonly companyId: string;
  readonly dataset: string;
  readonly entities: readonly LegacyEntityKind[];
  readonly batchSize: number;
  readonly maxBatches?: number;
  readonly dryRun: boolean;
  readonly withAliases: boolean;
  /** The cut-over instant the identifier projection treats as the boundary. */
  readonly before: string;
}

function usage(): string {
  return [
    'usage: legacy-sanitize --company <uuid> --dataset <name> [options]',
    '',
    '  --company <uuid>     the one company to sanitize (required)',
    '  --dataset <name>     the synthetic fixture marker this database must carry (required)',
    '  --entity <name>      repeatable; one of case_message, service_case, handoff, audit_event',
    '  --batch-size <n>     rows per committed batch, 1..500 (default 100)',
    '  --max-batches <n>    stop after n batches, to rehearse an interruption',
    '  --dry-run            decide and count, commit nothing (including aliases)',
    '  --aliases            also map prior projection identifiers outward, once',
    '  --before <iso>       cut-over instant for --aliases (required with --aliases)',
    '  --help               show this message; no database connection is opened',
    '',
    'environment:',
    '  TEEKIROL_LEGACY_SANITATION_PROOFS  comma-separated synthetic proof values, matched',
    '                                     literally and never printed or stored',
  ].join('\n');
}

/**
 * The exact option surface.
 *
 * Every other token is refused: a mistyped `--dry-run` would otherwise be accepted as an unknown
 * word and the run would write to a marked fixture. Options are either a switch that takes no
 * value, or one that requires exactly one.
 */
const SWITCH_OPTIONS: ReadonlySet<string> = new Set(['dry-run', 'aliases']);

/** Options that carry one value. `entity` is the only repeatable one. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  'company',
  'dataset',
  'entity',
  'batch-size',
  'max-batches',
  'before',
]);

const HELP = '--help';

export function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  const entities: LegacyEntityKind[] = [];
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (!token.startsWith('--')) throw new LayerRefusal('fixture_dataset_required');
    const key = token.slice(2);
    if (SWITCH_OPTIONS.has(key)) {
      flags.add(key);
      continue;
    }
    if (!VALUE_OPTIONS.has(key)) throw new LayerRefusal('fixture_dataset_required');
    const next = argv[index + 1];
    // A value is mandatory. `--entity` with nothing after it must not silently mean "every
    // table", and an option whose value is another option is a missing value, not one of them.
    if (next === undefined || next.startsWith('--')) {
      throw new LayerRefusal('fixture_dataset_required');
    }
    // `--entity` is documented as repeatable, so every occurrence is kept and each is validated.
    if (key === 'entity') entities.push(next as LegacyEntityKind);
    else values.set(key, next);
    index += 1;
  }
  const companyId = values.get('company');
  const dataset = values.get('dataset');
  if (companyId === undefined || dataset === undefined) {
    throw new LayerRefusal('fixture_dataset_required');
  }
  for (const name of entities) {
    if (!(name in LEGACY_ENTITIES)) throw new LayerRefusal('fixture_dataset_required');
  }
  const batchSize = Number(values.get('batch-size') ?? '100');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
    throw new LayerRefusal('fixture_dataset_required');
  }
  const maxBatchesRaw = values.get('max-batches');
  const maxBatches = maxBatchesRaw === undefined ? undefined : Number(maxBatchesRaw);
  if (maxBatches !== undefined && (!Number.isInteger(maxBatches) || maxBatches < 1)) {
    throw new LayerRefusal('fixture_dataset_required');
  }
  const withAliases = flags.has('aliases');
  const before = values.get('before');
  if (withAliases && before === undefined) throw new LayerRefusal('fixture_dataset_required');
  if (before !== undefined && !Number.isFinite(Date.parse(before))) {
    throw new LayerRefusal('fixture_dataset_required');
  }
  return {
    companyId,
    dataset,
    entities: entities.length === 0 ? ENTITY_ORDER : entities,
    batchSize,
    ...(maxBatches === undefined ? {} : { maxBatches }),
    dryRun: flags.has('dry-run'),
    withAliases,
    before: before ?? new Date(0).toISOString(),
  };
}

/** Refuse anything that is not a loopback database: this tool has no production mode. */
/**
 * Preprocess the configured proof values once, before any value is decided.
 *
 * A proof is trimmed, deduplicated and bounded to the detector's own limit; an entry too short to
 * match anything is dropped rather than matching inside unrelated words. The list stays in
 * memory: it is passed to the decision and never printed, counted or stored.
 */
export function preprocessProofs(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.length === 0) return [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value.length >= 4) seen.add(value);
  }
  return [...seen].slice(0, 8);
}

export function assertLoopback(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new LayerRefusal('fixture_dataset_required');
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new LayerRefusal('fixture_dataset_required');
  }
}

/** Exit codes a caller can branch on: 0 done, 2 refused, 3 retry later, 4 storage fault. */
const EXIT_REFUSED = 2;
const EXIT_RETRY = 3;
const EXIT_STORAGE = 4;

/** Outcomes that mean the slice was not taken and a later run should try again. */
const RETRY_OUTCOMES: readonly SanitationProgress['outcome'][] = [
  'leased',
  'contended',
  'settings_moved',
];

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  // Help is answered before anything else: it opens no connection, so it works on a machine with
  // no fixture database, and it never falls through to a run.
  if (argv.includes(HELP)) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const url = process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL;
  if (url === undefined || url.length === 0) {
    process.stderr.write('legacy-sanitize: TEEKIROL_LEGACY_SANITATION_DATABASE_URL is not set\n');
    return EXIT_REFUSED;
  }
  let args: Args;
  try {
    // Both refusals are typed: a wrong database host is refused exactly like a bad argument, and
    // neither escapes as an unhandled rejection.
    assertLoopback(url);
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof LayerRefusal) {
      process.stderr.write(`${usage()}\n`);
      return EXIT_REFUSED;
    }
    throw error;
  }

  const client: PrismaClient = createLegacySanitationClient(url);
  // One opaque label per process: it fences this writer against another operator and names no
  // person, host or address.
  const leaseOwner = `run-${randomUUID().slice(0, 8)}`;
  const proofs = preprocessProofs(process.env.TEEKIROL_LEGACY_SANITATION_PROOFS);
  const results: SanitationProgress[] = [];
  try {
    for (const entity of args.entities) {
      const progress = await runSanitation(client, {
        companyId: args.companyId,
        entity,
        dataset: args.dataset,
        batchSize: args.batchSize,
        leaseOwner,
        ...(args.maxBatches === undefined ? {} : { maxBatches: args.maxBatches }),
        ...(args.dryRun ? { dryRun: true } : {}),
        ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
      });
      results.push(progress);
      // A slice another writer holds, a row the application changed or a revision that moved all
      // mean this run made no progress on this table: stop rather than decide the next one.
      if (RETRY_OUTCOMES.includes(progress.outcome)) break;
    }
    const aliases = args.withAliases
      ? await projectLegacyIdentifiers(client, {
          companyId: args.companyId,
          dataset: args.dataset,
          before: args.before,
          // `--dry-run` commits nothing, and that includes the outward mapping: it is counted
          // and reported, never written.
          ...(args.dryRun ? { dryRun: true } : {}),
        })
      : undefined;
    // Counters only. No identifier, no value and no company is printed.
    const output = {
      results: results.map((result) => ({
        entity: result.entity,
        outcome: result.outcome,
        done: result.done,
        batches: result.batches,
        scanned: result.scanned,
        sanitized: result.sanitized,
        quarantined: result.quarantined,
        unchanged: result.unchanged,
        skipped: result.skipped,
      })),
      ...(aliases === undefined
        ? {}
        : {
            aliases: {
              mapped: aliases.mapped,
              existing: aliases.existing,
              applied: aliases.applied,
            },
          }),
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return results.some((result) => RETRY_OUTCOMES.includes(result.outcome)) ? EXIT_RETRY : 0;
  } catch (error) {
    if (error instanceof LayerRefusal) {
      process.stderr.write(`legacy-sanitize: refused (${error.code})\n`);
      return EXIT_REFUSED;
    }
    // A storage fault reports a code, never a driver message: a driver error can quote a value.
    process.stderr.write('legacy-sanitize: storage fault\n');
    return EXIT_STORAGE;
  } finally {
    await client.$disconnect();
  }
}

/**
 * Run only when this file is the program.
 *
 * The option parser, the loopback refusal and the command itself are exported so the fixture test
 * suite can exercise each advertised option without a second copy of the rules.
 */
const entry = process.argv[1] ?? '';
if (/legacy-sanitize-cli\.(ts|js|mts|mjs)$/.test(entry)) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
