/**
 * Unit checks for the fixture-only sanitation CLI's option contract.
 *
 * Every option the tool advertises is exercised here through the same parser the command uses:
 * a repeated `--entity`, the batch bound, the alias cut-over requirement and the two typed
 * refusals. No database and no connection string is involved, and nothing printed by the parser
 * carries a row, an identifier or a value.
 */
import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';

import { LayerRefusal } from '../../src/maintenance/legacy-sanitation.js';
import {
  assertLoopback,
  main,
  parseArgs,
  preprocessProofs,
  type Args,
} from '../../src/maintenance/legacy-sanitize-cli.js';

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const BASE = ['--company', COMPANY, '--dataset', 'legacy-cli-test'] as const;

function refused(work: () => unknown): void {
  assert.throws(work, (error: unknown) => error instanceof LayerRefusal);
}

test('a repeated --entity keeps every table in the order given', () => {
  const args: Args = parseArgs([
    ...BASE,
    '--entity',
    'handoff',
    '--entity',
    'case_message',
    '--entity',
    'audit_event',
  ]);
  assert.deepEqual(args.entities, ['handoff', 'case_message', 'audit_event']);
});

test('no --entity means every table, and an unknown one is refused', () => {
  assert.deepEqual(parseArgs([...BASE]).entities, [
    'case_message',
    'service_case',
    'handoff',
    'audit_event',
  ]);
  refused(() => parseArgs([...BASE, '--entity', 'refunds']));
});

test('the documented bounds and cut-over rule are enforced', () => {
  assert.equal(parseArgs([...BASE]).batchSize, 100);
  assert.equal(parseArgs([...BASE, '--batch-size', '500']).batchSize, 500);
  refused(() => parseArgs([...BASE, '--batch-size', '501']));
  refused(() => parseArgs([...BASE, '--batch-size', '0']));
  refused(() => parseArgs([...BASE, '--max-batches', '0']));
  // `--aliases` needs the cut-over instant it treats as the boundary.
  refused(() => parseArgs([...BASE, '--aliases']));
  refused(() => parseArgs([...BASE, '--aliases', '--before', 'not-an-instant']));
  const aliased = parseArgs([...BASE, '--aliases', '--before', '2026-06-01T00:00:00.000Z']);
  assert.equal(aliased.withAliases, true);
  assert.equal(aliased.before, '2026-06-01T00:00:00.000Z');
});

test('a dry run is a flag, and a missing company or dataset is refused', () => {
  assert.equal(parseArgs([...BASE, '--dry-run']).dryRun, true);
  assert.equal(parseArgs([...BASE]).dryRun, false);
  refused(() => parseArgs(['--dataset', 'legacy-cli-test']));
  refused(() => parseArgs(['--company', COMPANY]));
  refused(() => parseArgs(['company', COMPANY]));
});

test('an unknown option is refused rather than ignored', () => {
  // A mistyped switch would otherwise be accepted as an unknown word, and the run would write to
  // a marked fixture while the operator believed it was a dry run.
  refused(() => parseArgs([...BASE, '--dry-runn']));
  refused(() => parseArgs([...BASE, '--dryrun']));
  refused(() => parseArgs([...BASE, '--dry_run']));
  refused(() => parseArgs([...BASE, '--entityy', 'handoff']));
  refused(() => parseArgs([...BASE, '--verbose']));
  // A switch takes no value: a value after one is not silently absorbed either.
  refused(() => parseArgs([...BASE, '--dry-run', 'yes']));
  refused(() => parseArgs([...BASE, '--aliases', '--dry-run', 'true']));
});

test('an option that needs a value is refused when its value is missing', () => {
  // A lone `--entity` must not fall back to "every table".
  refused(() => parseArgs([...BASE, '--entity']));
  refused(() => parseArgs([...BASE, '--entity', '--dry-run']));
  refused(() => parseArgs(['--company']));
  refused(() => parseArgs(['--company', '--dataset', 'legacy-cli-test']));
  refused(() => parseArgs([...BASE, '--batch-size']));
  refused(() => parseArgs([...BASE, '--max-batches']));
  refused(() => parseArgs([...BASE, '--aliases', '--before']));
});

test('only a loopback database is accepted, and the refusal is typed', () => {
  assert.doesNotThrow(() => assertLoopback('postgresql://u:p@127.0.0.1:5432/db'));
  assert.doesNotThrow(() => assertLoopback('postgresql://u:p@localhost:5432/db'));
  refused(() => assertLoopback('postgresql://u:p@db.example.invalid:5432/db'));
  refused(() => assertLoopback('not a url'));
});

test('configured proof values are trimmed, deduplicated and bounded', () => {
  assert.deepEqual(preprocessProofs(undefined), []);
  assert.deepEqual(preprocessProofs(''), []);
  // A value too short to match anything is dropped rather than matching inside other words.
  assert.deepEqual(preprocessProofs(' 918273 , 918273,123, 918273 '), ['918273']);
  assert.equal(preprocessProofs('1111,2222,3333,4444,5555,6666,7777,8888,9999').length, 8);
});

test('a lone --help prints the usage and opens no connection', async () => {
  const printed: string[] = [];
  const stream = process.stdout as unknown as { write: (chunk: unknown) => boolean };
  const original = stream.write.bind(process.stdout);
  const previousUrl = process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL;
  // Help must work on a machine with no fixture database, so no connection string is provided.
  delete process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL;
  stream.write = (chunk: unknown): boolean => {
    printed.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = await main(['--help']);
  } finally {
    stream.write = original;
    if (previousUrl !== undefined) process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL = previousUrl;
  }

  assert.equal(code, 0);
  const output = printed.join('');
  assert.match(output, /usage: legacy-sanitize --company <uuid> --dataset <name>/);
  // Every advertised option is in the message the operator reads.
  for (const option of ['--company', '--dataset', '--entity', '--batch-size', '--max-batches', '--dry-run', '--aliases', '--before']) {
    assert.equal(output.includes(option), true, `${option} is documented`);
  }
});

test('a run without a connection string is refused, not attempted', async () => {
  const previousUrl = process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL;
  delete process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL;
  const printed: string[] = [];
  const stream = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const original = stream.write.bind(process.stderr);
  stream.write = (chunk: unknown): boolean => {
    printed.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = await main([...BASE]);
  } finally {
    stream.write = original;
    if (previousUrl !== undefined) process.env.TEEKIROL_LEGACY_SANITATION_DATABASE_URL = previousUrl;
  }

  // Refused before any client is created: the exit code says so and nothing was printed to stdout.
  assert.equal(code, 2);
  assert.match(printed.join(''), /TEEKIROL_LEGACY_SANITATION_DATABASE_URL is not set/);
});
