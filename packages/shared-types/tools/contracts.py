"""Contract helpers for the Python runtime.

This module is the Python counterpart of `packages/shared-types/src`: it implements the
canonical JSON encoding used for parameter digests, a validator for the JSON Schema
subset used by `schemas/v1`, and the secret scan. It deliberately depends on the
standard library only, so the AI service and CI can verify fixtures without adding a
package.

The JSON Schema features used by these contracts are: `type`, `properties`, `required`,
`additionalProperties: false`, `items`, `minItems`, `maxItems`, `uniqueItems`, `enum`,
`const`, `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, `format` (`uuid`,
`date-time`), `$defs`, local and file-relative `$ref`, `oneOf`, `anyOf` and `allOf`.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import re
from pathlib import Path
from typing import Any, Iterable, Mapping

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_DIRECTORY = PACKAGE_ROOT / "schemas" / "v1"
FIXTURE_DIRECTORY = PACKAGE_ROOT / "fixtures" / "v1"

_ASCII_KEY = re.compile(r"^[\x20-\x7e]+$")
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_DATE_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")

FORBIDDEN_RECORD_KEY = re.compile(
    r"^(otp|otp_?code|one_?time_?code|pin|passcode|password|secret|verification_?secret"
    r"|security_?answer|card_?number|full_?card_?number|pan|cvv|cvc|track_?data)$",
    re.IGNORECASE,
)


class ContractError(ValueError):
    """Raised when a value cannot be encoded or a contract rule is broken."""


# The JavaScript runtime encodes numbers with IEEE doubles, so a larger integer could
# not survive the trip through a JSON document unchanged.
MAX_SAFE_INTEGER = 2**53 - 1


def has_unpaired_surrogate(value: str) -> bool:
    """True for a string with a UTF-16 surrogate that is not part of a pair.

    Such a string has no UTF-8 encoding, so the digest could not agree with the
    TypeScript runtime.
    """
    index = 0
    length = len(value)
    while index < length:
        unit = ord(value[index])
        if 0xDC00 <= unit <= 0xDFFF:
            return True
        if 0xD800 <= unit <= 0xDBFF:
            if index + 1 >= length or not 0xDC00 <= ord(value[index + 1]) <= 0xDFFF:
                return True
            index += 2
            continue
        index += 1
    return False


def canonical_json(value: Any, path: str = "$") -> str:
    """Canonical JSON encoding used for every parameter digest.

    Keys are printable ASCII and sorted, numbers must be safe integers, strings must be
    well-formed UTF-16, `null` is not allowed and there is no insignificant whitespace.
    `src/digest.ts` produces the same bytes.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        if has_unpaired_surrogate(value):
            raise ContractError(f"{path}: string contains an unpaired surrogate")
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        if not -MAX_SAFE_INTEGER <= value <= MAX_SAFE_INTEGER:
            raise ContractError(f"{path}: {value} is outside the exact integer range shared with the TypeScript runtime")
        return str(value)
    if isinstance(value, float):
        raise ContractError(f"{path}: parameters may not contain the non-integer number {value!r}")
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(item, f"{path}[{index}]") for index, item in enumerate(value)) + "]"
    if isinstance(value, Mapping):
        for key in value:
            if not isinstance(key, str) or not _ASCII_KEY.match(key):
                raise ContractError(f"{path}: object key {key!r} is not printable ASCII")
        parts = [
            f"{json.dumps(key, ensure_ascii=False)}:{canonical_json(value[key], f'{path}.{key}')}"
            for key in sorted(value)
        ]
        return "{" + ",".join(parts) + "}"
    raise ContractError(f"{path}: {type(value).__name__} is not allowed in canonical parameters")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parameters_digest(parameters: Any) -> str:
    """`sha256:<hex>` digest of a parameter object."""
    return "sha256:" + sha256_hex(canonical_json(parameters))


def find_forbidden_keys(value: Any, path: str = "$") -> list[str]:
    """JSON paths of verification secrets or full card numbers recorded in a value."""
    found: list[str] = []
    if isinstance(value, Mapping):
        for key, child in value.items():
            child_path = f"{path}.{key}"
            if isinstance(key, str) and FORBIDDEN_RECORD_KEY.match(key):
                found.append(child_path)
            found.extend(find_forbidden_keys(child, child_path))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            found.extend(find_forbidden_keys(item, f"{path}[{index}]"))
    return found


class SchemaRegistry:
    """Loads `schemas/v1` and validates instances against them."""

    def __init__(self, directory: Path = SCHEMA_DIRECTORY) -> None:
        self._directory = directory
        self._cache: dict[str, dict[str, Any]] = {}

    def schema(self, name: str) -> dict[str, Any]:
        file_name = name if name.endswith(".json") else f"{name}.schema.json"
        if file_name not in self._cache:
            path = self._directory / file_name
            if not path.exists():
                raise ContractError(f"unknown schema {name!r}: {path} does not exist")
            self._cache[file_name] = json.loads(path.read_text(encoding="utf-8"))
        return self._cache[file_name]

    def validate(self, instance: Any, name: str) -> list[str]:
        """Returns a list of human-readable violations; empty means valid."""
        return self._validate(instance, self.schema(name), name if name.endswith(".json") else f"{name}.schema.json", "$")

    # -- internals ---------------------------------------------------------

    def _resolve_ref(self, reference: str, current_file: str) -> tuple[dict[str, Any], str]:
        file_part, _, pointer = reference.partition("#")
        target_file = file_part or current_file
        target = self.schema(target_file)
        for token in [part for part in pointer.split("/") if part]:
            token = token.replace("~1", "/").replace("~0", "~")
            if not isinstance(target, dict) or token not in target:
                raise ContractError(f"unresolvable $ref {reference!r} in {current_file}")
            target = target[token]
        return target, target_file

    def _validate(self, instance: Any, schema: dict[str, Any], current_file: str, path: str) -> list[str]:
        errors: list[str] = []

        if "$ref" in schema:
            resolved, resolved_file = self._resolve_ref(schema["$ref"], current_file)
            return self._validate(instance, resolved, resolved_file, path)

        if "allOf" in schema:
            for sub_schema in schema["allOf"]:
                errors.extend(self._validate(instance, sub_schema, current_file, path))

        if "anyOf" in schema:
            if all(self._validate(instance, sub_schema, current_file, path) for sub_schema in schema["anyOf"]):
                errors.append(f"{path}: matches none of the allowed forms")

        if "oneOf" in schema:
            matches = [sub for sub in schema["oneOf"] if not self._validate(instance, sub, current_file, path)]
            if len(matches) != 1:
                errors.append(f"{path}: must match exactly one allowed form, matched {len(matches)}")

        if "const" in schema and instance != schema["const"]:
            errors.append(f"{path}: must be {schema['const']!r}")
        if "enum" in schema and instance not in schema["enum"]:
            errors.append(f"{path}: {instance!r} is not one of {schema['enum']}")

        expected_type = schema.get("type")
        if expected_type is not None and not _matches_type(instance, expected_type):
            errors.append(f"{path}: expected {expected_type}, got {_type_name(instance)}")
            return errors

        if isinstance(instance, str):
            if "minLength" in schema and len(instance) < schema["minLength"]:
                errors.append(f"{path}: shorter than {schema['minLength']} characters")
            if "maxLength" in schema and len(instance) > schema["maxLength"]:
                errors.append(f"{path}: longer than {schema['maxLength']} characters")
            if "pattern" in schema and not re.search(schema["pattern"], instance):
                errors.append(f"{path}: {instance!r} does not match {schema['pattern']}")
            if schema.get("format") == "uuid" and not _UUID.match(instance):
                errors.append(f"{path}: {instance!r} is not a UUID")
            if schema.get("format") == "date-time" and not _is_date_time(instance):
                errors.append(f"{path}: {instance!r} is not an RFC 3339 timestamp")

        if isinstance(instance, (int, float)) and not isinstance(instance, bool):
            if "minimum" in schema and instance < schema["minimum"]:
                errors.append(f"{path}: {instance} is less than {schema['minimum']}")
            if "maximum" in schema and instance > schema["maximum"]:
                errors.append(f"{path}: {instance} is greater than {schema['maximum']}")

        if isinstance(instance, list):
            if "minItems" in schema and len(instance) < schema["minItems"]:
                errors.append(f"{path}: fewer than {schema['minItems']} items")
            if "maxItems" in schema and len(instance) > schema["maxItems"]:
                errors.append(f"{path}: more than {schema['maxItems']} items")
            if schema.get("uniqueItems"):
                encoded = [json.dumps(item, sort_keys=True) for item in instance]
                if len(set(encoded)) != len(encoded):
                    errors.append(f"{path}: items are not unique")
            item_schema = schema.get("items")
            if isinstance(item_schema, dict):
                for index, item in enumerate(instance):
                    errors.extend(self._validate(item, item_schema, current_file, f"{path}[{index}]"))

        if isinstance(instance, Mapping):
            for key in schema.get("required", []):
                if key not in instance:
                    errors.append(f"{path}: missing required property {key!r}")
            properties = schema.get("properties", {})
            for key, value in instance.items():
                if key in properties:
                    errors.extend(self._validate(value, properties[key], current_file, f"{path}.{key}"))
                elif schema.get("additionalProperties", True) is False:
                    errors.append(f"{path}: unexpected property {key!r}")

        return errors


def _matches_type(instance: Any, expected: str) -> bool:
    if expected == "object":
        return isinstance(instance, Mapping)
    if expected == "array":
        return isinstance(instance, list)
    if expected == "string":
        return isinstance(instance, str)
    if expected == "integer":
        return isinstance(instance, int) and not isinstance(instance, bool)
    if expected == "number":
        return isinstance(instance, (int, float)) and not isinstance(instance, bool)
    if expected == "boolean":
        return isinstance(instance, bool)
    if expected == "null":
        return instance is None
    return False


def _type_name(instance: Any) -> str:
    if instance is None:
        return "null"
    if isinstance(instance, bool):
        return "boolean"
    if isinstance(instance, int):
        return "integer"
    if isinstance(instance, float):
        return "number"
    if isinstance(instance, str):
        return "string"
    if isinstance(instance, list):
        return "array"
    if isinstance(instance, Mapping):
        return "object"
    return type(instance).__name__


def _is_date_time(value: str) -> bool:
    if not _DATE_TIME.match(value):
        return False
    try:
        datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def load_fixture(relative_path: str) -> Any:
    path = FIXTURE_DIRECTORY / relative_path
    return json.loads(path.read_text(encoding="utf-8"))


def write_fixture(relative_path: str, document: Any) -> None:
    path = FIXTURE_DIRECTORY / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def unique(values: Iterable[str]) -> list[str]:
    """Order-preserving de-duplication used when reporting violations."""
    seen: dict[str, None] = {}
    for value in values:
        seen.setdefault(value, None)
    return list(seen)
