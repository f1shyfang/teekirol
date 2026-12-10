/**
 * The domain host.
 *
 * The runner starts this file with `tsx` so the scenarios execute against the TypeScript
 * sources of the pure reducers and the shared contracts, without a build step of their own.
 * It writes one JSON document to stdout: the sections, their checks and their metrics.
 * Nothing here opens a socket, a database or a file outside the ones named on the command
 * line, and nothing here writes to the repository.
 */
import { readFileSync } from 'node:fs';

import type { Section } from './facts.mts';
import { calibrationSection } from './scenarios/calibration.mts';
import { replyChronologySection } from './scenarios/qa-reply.mts';
import { feeTrendSection } from './scenarios/trends.mts';
import { feeDisclosureSection } from './scenarios/fees.mts';
import { shadowSection } from './scenarios/shadow.mts';
import { scopeSection } from './scenarios/scope.mts';

interface HostRequest {
  readonly calibrationDir?: string;
  readonly sections?: readonly string[];
}

async function main(): Promise<void> {
  const requestArg = process.argv[2];
  const request: HostRequest = requestArg === undefined ? {} : JSON.parse(readFileSync(requestArg, 'utf8'));
  const wanted = new Set(request.sections ?? ['qa']);

  const sections: Section[] = [];
  if (wanted.has('calibration')) sections.push(calibrationSection(request.calibrationDir));
  if (wanted.has('qa')) sections.push(replyChronologySection());
  if (wanted.has('trends')) sections.push(feeTrendSection());
  if (wanted.has('reviews')) sections.push(feeDisclosureSection());
  if (wanted.has('shadow')) sections.push(shadowSection());
  if (wanted.has('scope')) sections.push(scopeSection());

  process.stdout.write(`${JSON.stringify({ sections }, null, 0)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}\n`);
  process.exitCode = 1;
});
