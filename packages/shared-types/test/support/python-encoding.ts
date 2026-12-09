import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { PACKAGE_ROOT } from './fixtures.js';

/**
 * Runs values through `tools/contracts.py`, the Python runtime that shares the fixture
 * set, so a digest test states the cross-runtime agreement instead of assuming it.
 *
 * Values are sent as JSON, so only JSON-representable values can be compared: the
 * JavaScript side of a non-JSON value (a `Date`, a sparse array) is tested on its own.
 */
export interface PythonEncoding {
  readonly canonical?: string;
  readonly digest?: string;
  readonly error?: string;
}

const SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1])
import contracts

def encode(value):
    try:
        return {"canonical": contracts.canonical_json(value), "digest": contracts.parameters_digest(value)}
    except (contracts.ContractError, ValueError, UnicodeError) as error:
        return {"error": str(error)}

cases = json.load(sys.stdin)
print(json.dumps([encode(case["value"]) for case in cases]))
`;

export function pythonEncodings(values: readonly unknown[]): PythonEncoding[] {
  const input = JSON.stringify(values.map((value) => ({ value })));
  const result = spawnSync('python3', ['-c', SCRIPT, resolve(PACKAGE_ROOT, 'tools')], { input, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`python3 could not encode the cases: ${result.stderr}`);
  return JSON.parse(result.stdout) as PythonEncoding[];
}
