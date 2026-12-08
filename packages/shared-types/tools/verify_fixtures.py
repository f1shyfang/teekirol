"""Verifies the shared contracts fixtures from the Python runtime.

Every fixture in `fixtures/v1/manifest.json` is validated against its JSON Schema in
`schemas/v1` and then against the cross-field rules in `tools/semantic.py`. A fixture
marked invalid must trip the check it names, so a lost invariant fails here instead of
silently passing.

The standard library is enough: no package needs to be installed. The TypeScript
counterpart runs the same manifest in `npm test`.

    python3 tools/verify_fixtures.py [--quiet]
"""

from __future__ import annotations

import json
import sys
from typing import Any

from contracts import ContractError, FIXTURE_DIRECTORY, SchemaRegistry, load_fixture
from semantic import run_checks


def load_manifest() -> dict[str, Any]:
    return json.loads((FIXTURE_DIRECTORY / "manifest.json").read_text(encoding="utf-8"))


def verify_fixture(registry: SchemaRegistry, entry: dict[str, Any]) -> tuple[bool, list[str]]:
    """Returns (accepted, messages) where messages explain a failure."""
    document = load_fixture(entry["path"])
    schema_errors = registry.validate(document, entry["schema"])
    semantic_violations = run_checks(entry["schema"], document)

    expectation = entry["expect"]
    if expectation["valid"]:
        messages = [f"schema: {error}" for error in schema_errors]
        messages += [f"{violation.code}: {violation.message}" for violation in semantic_violations]
        return (not messages, messages)

    expected_code = expectation["code"]
    found_codes = ["schema"] if schema_errors else []
    found_codes += [violation.code for violation in semantic_violations]
    if expected_code not in found_codes:
        return (
            False,
            [f"expected the fixture to trip {expected_code!r}, found {sorted(set(found_codes)) or 'no violations'}"],
        )
    return (True, [])


def main(argv: list[str]) -> int:
    quiet = "--quiet" in argv
    manifest = load_manifest()
    registry = SchemaRegistry()

    failures: list[str] = []
    accepted_valid = 0
    rejected_invalid = 0

    for entry in manifest["fixtures"]:
        passed, messages = verify_fixture(registry, entry)
        expectation = "valid" if entry["expect"]["valid"] else f"invalid:{entry['expect']['code']}"
        if passed:
            if entry["expect"]["valid"]:
                accepted_valid += 1
            else:
                rejected_invalid += 1
            if not quiet:
                print(f"  PASS  {entry['path']:<58} {expectation}")
        else:
            failures.append(entry["path"])
            print(f"  FAIL  {entry['path']:<58} {expectation}")
            for message in messages:
                print(f"        {message}")

    total = len(manifest["fixtures"])
    contracts_version = manifest["contractVersion"]
    print()
    print(f"contracts v{contracts_version}: {total} fixtures")
    print(f"  accepted valid:    {accepted_valid}")
    print(f"  rejected invalid:  {rejected_invalid}")
    if failures:
        print(f"  failed:            {len(failures)}")
        for path in failures:
            print(f"    - {path}")
        return 1
    print("  python runtime verification passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except ContractError as error:
        print(f"contract error: {error}", file=sys.stderr)
        sys.exit(2)
