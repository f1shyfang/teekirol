"""Thin acceptance adapter over the fixed synthetic prepared-target vectors.

The phase 3 contract group of the Conversations Python SDK needs two things that
must not come from the implementation under test: the exact request-target bytes
a page read is expected to put on the wire, and an independent reading of what
those bytes mean once a strict, once-only percent decoder has been applied.

Both live in ``contract-vectors.json`` beside this module and nowhere else. This
adapter loads that file, refuses it unless the literals agree with each other,
and exposes the result as fixed observations: one prepared target per supplied
page query, the literal suffix, the literal decoded component values, and the
recorded baseline differences of the provisional pin.

What this module deliberately is not:

* it does not import the SDK, a serializer, a Node client or any server code;
* it opens no socket, starts no process, reads no database and runs no mounted
  query, so it cannot supply a decoder observation;
* it computes no expectation. ``decode_query_component`` is a reference reading
  of a literal byte string, used to confirm that the recorded literal values are
  the ones those bytes spell, never to invent them.

A prepared target that the vectors do not already contain is a defect in the
vectors, not something this adapter may derive.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from types import MappingProxyType
from typing import Final, Mapping

VECTORS_PATH: Final[Path] = Path(__file__).with_name("contract-vectors.json")

#: Fixed case names, in vector order. Exactly these four page queries exist.
TARGET_CASES: Final[tuple[str, ...]] = (
    "no_query",
    "limit_one",
    "limit_seven_and_cursor",
    "cursor_only",
)

#: The only two query keys the page operation may ever carry.
QUERY_KEYS: Final[tuple[str, ...]] = ("limit", "cursor")

_UUID_V4: Final[re.Pattern[str]] = re.compile(
    r"\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z"
)
_HEX_DIGITS: Final[frozenset[str]] = frozenset("0123456789ABCDEFabcdef")
_ASCII_PRINTABLE: Final[range] = range(0x20, 0x7F)


class VectorError(ValueError):
    """The fixed vectors are not internally consistent, so nothing may be read."""


class QueryDecodeError(ValueError):
    """A query component is not a well-formed, once-encoded UTF-8 byte string."""


@dataclass(frozen=True, slots=True)
class PreparedTarget:
    """One fixed page-query case: the supplied values and the expected target."""

    case: str
    limit: int | None
    cursor: str | None
    suffix: str
    target: str
    decoded: Mapping[str, str]


def decode_query_component(escaped: str) -> str:
    """Percent-decode one component exactly once, then decode strict UTF-8.

    This is a reference reading of the wire form, written from the contract's own
    description: an uppercase *or* lowercase ``%HH`` escape is read once, a literal
    ``+`` is a plus rather than a space, and every unescaped character must be
    printable ASCII. A malformed escape or a byte string that is not valid UTF-8
    is refused instead of replaced.

    Only this reference reading accepts both cases. The SDK's own emitted wire form
    is fixed separately: the four prepared targets above spell their escapes in
    uppercase, and nothing here may relax that.
    """

    if not isinstance(escaped, str):
        raise QueryDecodeError("a query component must be a string")
    raw = bytearray()
    index = 0
    while index < len(escaped):
        character = escaped[index]
        if character == "%":
            triple = escaped[index : index + 3]
            malformed = (
                len(triple) != 3
                or triple[1] not in _HEX_DIGITS
                or triple[2] not in _HEX_DIGITS
            )
            if malformed:
                raise QueryDecodeError("a percent escape is malformed")
            raw.append(int(triple[1:], 16))
            index += 3
            continue
        code_point = ord(character)
        if code_point not in _ASCII_PRINTABLE:
            raise QueryDecodeError("an unescaped character is not printable ASCII")
        raw.append(0x2B if character == "+" else code_point)
        index += 1
    try:
        return raw.decode("utf-8", "strict")
    except UnicodeDecodeError as error:
        raise QueryDecodeError(
            "the decoded bytes are not whole UTF-8 sequences"
        ) from error


def parse_target(target: str) -> tuple[str, Mapping[str, str]]:
    """Split one prepared request target into its path and decoded query values.

    Only the shape the contract permits is accepted: printable ASCII, no
    fragment, no repeated key and no key other than ``limit`` or ``cursor``.
    """

    if not isinstance(target, str) or not target:
        raise VectorError("a prepared target must be a nonempty string")
    if any(ord(character) not in _ASCII_PRINTABLE for character in target):
        raise VectorError("a prepared target must be printable ASCII")
    if "#" in target:
        raise VectorError("a prepared target must not carry a fragment")
    path, separator, suffix = target.partition("?")
    if not path.startswith("/"):
        raise VectorError("a prepared target must start at its path")
    values: dict[str, str] = {}
    if separator:
        for pair in suffix.split("&"):
            key, _, escaped = pair.partition("=")
            if key not in QUERY_KEYS:
                raise VectorError("a prepared target carries an unknown query key")
            if key in values:
                raise VectorError("a prepared target repeats a query key")
            values[key] = decode_query_component(escaped)
    return path, MappingProxyType(values)


def _as_object(value: object, label: str) -> Mapping[str, object]:
    if not isinstance(value, dict):
        raise VectorError(f"{label} must be an object")
    return value


def _as_string(value: object, label: str) -> str:
    if not isinstance(value, str):
        raise VectorError(f"{label} must be a string")
    return value


def _as_int(value: object, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise VectorError(f"{label} must be an integer")
    return value


@lru_cache(maxsize=1)
def _document() -> Mapping[str, object]:
    raw = VECTORS_PATH.read_bytes()
    try:
        loaded = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise VectorError("the vector file is not UTF-8 JSON") from error
    document = _as_object(loaded, "vectors")
    if document.get("group") != "test_provisional_contract":
        raise VectorError("the vector file belongs to another group")
    return document


@lru_cache(maxsize=1)
def _prepared_targets() -> tuple[PreparedTarget, ...]:
    document = _document()
    path = _as_string(
        document.get("conversation_message_path"), "conversation_message_path"
    )
    conversation_id = _as_string(document.get("conversation_id"), "conversation_id")
    if not _UUID_V4.match(conversation_id):
        raise VectorError("the fixed conversation ID is not a canonical UUIDv4")
    if path != f"/v1/conversations/{conversation_id}/messages":
        raise VectorError(
            "the fixed message path does not carry the fixed conversation ID"
        )
    entries = document.get("prepared_targets")
    if not isinstance(entries, list):
        raise VectorError("prepared_targets must be a list")
    if len(entries) != len(TARGET_CASES):
        raise VectorError("exactly four prepared targets are fixed")
    targets: list[PreparedTarget] = []
    for index, entry in enumerate(entries):
        record = _as_object(entry, f"prepared_targets[{index}]")
        case = _as_string(record.get("case"), f"prepared_targets[{index}].case")
        if case != TARGET_CASES[index]:
            raise VectorError("the prepared targets are out of order")
        limit = record.get("limit")
        if limit is not None:
            limit = _as_int(limit, f"prepared_targets[{index}].limit")
        cursor = record.get("cursor")
        if cursor is not None:
            cursor = _as_string(cursor, f"prepared_targets[{index}].cursor")
        suffix = _as_string(record.get("suffix"), f"prepared_targets[{index}].suffix")
        target = _as_string(record.get("target"), f"prepared_targets[{index}].target")
        if target != f"{path}{suffix}":
            raise VectorError(f"the {case} target is not the fixed path plus its suffix")
        if any(ord(character) not in _ASCII_PRINTABLE for character in suffix):
            raise VectorError(f"the {case} suffix must be ASCII")
        if suffix and not suffix.startswith("?"):
            raise VectorError(f"the {case} suffix must start with its question mark")
        decoded_entry = _as_object(
            record.get("decoded"), f"prepared_targets[{index}].decoded"
        )
        decoded: dict[str, str] = {}
        for key, value in decoded_entry.items():
            decoded[key] = _as_string(value, f"prepared_targets[{index}].decoded.{key}")
        parsed_path, parsed = parse_target(target)
        if parsed_path != path:
            raise VectorError(f"the {case} target does not name the fixed message path")
        if dict(parsed) != decoded:
            raise VectorError(
                f"the {case} recorded values are not what its bytes decode to"
            )
        if set(decoded) - set(QUERY_KEYS):
            raise VectorError(f"the {case} records an unknown query key")
        supplied_limit = None if limit is None else str(limit)
        if decoded.get("limit") != supplied_limit:
            raise VectorError(
                f"the {case} limit literal disagrees with its decoded value"
            )
        if decoded.get("cursor") != cursor:
            raise VectorError(
                f"the {case} cursor literal disagrees with its decoded value"
            )
        targets.append(
            PreparedTarget(
                case=case,
                limit=limit,
                cursor=cursor,
                suffix=suffix,
                target=target,
                decoded=MappingProxyType(decoded),
            )
        )
    return tuple(targets)


def prepared_targets() -> tuple[PreparedTarget, ...]:
    """Return the four fixed prepared targets, in vector order."""

    return _prepared_targets()


def conversation_id() -> str:
    """Return the one fixed UUIDv4 every prepared target carries."""

    return _as_string(_document().get("conversation_id"), "conversation_id")


def conversation_message_path() -> str:
    """Return the fixed base path of every prepared target."""

    return _as_string(
        _document().get("conversation_message_path"), "conversation_message_path"
    )


def reference_decode_pairs() -> tuple[tuple[str, str], ...]:
    """Return the fixed ``(escaped, decoded)`` observations of single components."""

    pairs = _document().get("reference_decode")
    if not isinstance(pairs, list):
        raise VectorError("reference_decode must be a list")
    observations: list[tuple[str, str]] = []
    for index, entry in enumerate(pairs):
        record = _as_object(entry, f"reference_decode[{index}]")
        escaped = _as_string(record.get("escaped"), f"reference_decode[{index}].escaped")
        value = _as_string(record.get("value"), f"reference_decode[{index}].value")
        if decode_query_component(escaped) != value:
            raise VectorError(f"reference_decode[{index}] disagrees with its own escaped form")
        observations.append((escaped, value))
    return tuple(observations)


def reference_decode_rejections() -> tuple[str, ...]:
    """Return the fixed components a strict once-only decoder must refuse."""

    rejected = _document().get("reference_decode_rejections")
    if not isinstance(rejected, list):
        raise VectorError("reference_decode_rejections must be a list")
    observations: list[str] = []
    for index, entry in enumerate(rejected):
        escaped = _as_string(entry, f"reference_decode_rejections[{index}]")
        try:
            decode_query_component(escaped)
        except QueryDecodeError:
            observations.append(escaped)
            continue
        raise VectorError(f"reference_decode_rejections[{index}] is not actually refused")
    return tuple(observations)


def baseline_differences() -> tuple[Mapping[str, str], ...]:
    """Return the recorded baseline facts of the provisional pin.

    These are written facts, not observations of Node, a compiled decoder or a
    mounted route.
    """

    differences = _document().get("baseline_differences")
    if not isinstance(differences, list):
        raise VectorError("baseline_differences must be a list")
    records: list[Mapping[str, str]] = []
    for index, entry in enumerate(differences):
        record = _as_object(entry, f"baseline_differences[{index}]")
        subject = _as_string(record.get("subject"), f"baseline_differences[{index}].subject")
        if not subject:
            raise VectorError("every recorded difference names its subject")
        rendered: dict[str, str] = {}
        for key, value in record.items():
            rendered[key] = _as_string(value, f"baseline_differences[{index}].{key}")
        records.append(MappingProxyType(rendered))
    return tuple(records)


def contract_identity() -> Mapping[str, object]:
    """Return the frozen contract identity the vectors were written against."""

    return MappingProxyType(dict(_as_object(_document().get("contract"), "contract")))
