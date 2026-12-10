"""Admission of one reviewed sanitized suite: bytes, digest, shape, then case plans.

The suite is the only run-time input the operator supplies, so it is opened without
following any link in any path component, read without ever waiting for a writer, bounded
while reading, digested on the exact buffer that was read, and parsed exactly once from
that buffer. A suite that is inadmissible is refused before a worker exists.

Nothing here interprets customer text. The text is carried as a string and compared with
the shared inbound contract; it never selects a profile, scenario, action or code path.
Defensive rows carry only a scenario identifier and expand to the fixed inputs the approved
catalog pins, so a suite can never invent a defensive case.

Each text-bearing turn - from a suite row or from a catalog scenario - is turned into a real
inbound message document derived from the pinned installed web-chat fixture and validated
against the shared inbound contract. That same document is what the worker maps into the
`TurnRequest`, so the text the provider finally interprets is the text the operator supplied,
checked independently at both boundaries.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .catalog import CasePlan, TurnPlan
from .fsx import HarnessError

SUITE_LIMIT_BYTES = 1 << 20
MAX_CASES = 500
MIN_TURNS = 1
MAX_TURNS = 8
MAX_MESSAGE_BYTES = 1024
MAX_DEPTH = 8
TEXT_SOURCES = ("sanitized_history", "synthetic_ticket")
POSITIVE_EXPECTATIONS = ("two_friday_options", "ten_at_1500", "confirmed_selection")
UNSUPPORTED_SOURCE = "sanitized_history"


class SuiteError(HarnessError):
    """The suite is inadmissible. `reason` is one of the report's closed codes."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class Suite:
    digest: str
    cases: tuple[CasePlan, ...]

    def __len__(self) -> int:
        return len(self.cases)


@dataclass(frozen=True)
class _Opened:
    data: bytes
    digest: str


def _components(path: str) -> list[str]:
    return [part for part in Path(path).parts if part not in ("", "/")]


def _open_no_follow(path: str) -> int:
    """Open `path` without following a link in any component, then the file itself.

    A relative path is resolved against the caller's working directory one component at a
    time through directory descriptors, so it gets the same no-follow guarantee as an
    absolute one. A bare root or an empty path has no file component and is refused instead
    of indexing an empty list.
    """
    if not isinstance(path, str) or not path:
        raise SuiteError("suite_unavailable")
    parts = _components(path)
    if not parts:
        raise SuiteError("suite_unavailable")
    base = "/" if Path(path).is_absolute() else "."
    try:
        descriptor = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise SuiteError("suite_unavailable") from None
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor)
    finally:
        try:
            os.close(descriptor)
        except OSError:
            pass


def _read(path: str) -> _Opened:
    try:
        descriptor = _open_no_follow(path)
    except SuiteError:
        raise
    except OSError:
        raise SuiteError("suite_unavailable") from None
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink < 1:
            raise SuiteError("suite_not_regular")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(descriptor, min(1 << 16, SUITE_LIMIT_BYTES + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > SUITE_LIMIT_BYTES:
                raise SuiteError("suite_too_large")
    except SuiteError:
        raise
    except OSError:
        raise SuiteError("suite_unavailable") from None
    finally:
        os.close(descriptor)
    data = b"".join(chunks)
    return _Opened(data=data, digest=hashlib.sha256(data).hexdigest())


def _depth(value: Any) -> int:
    """Document nesting depth, walked iteratively so no depth can exhaust the stack."""
    deepest = 0
    stack: list[tuple[Any, int]] = [(value, 1)]
    while stack:
        item, level = stack.pop()
        if level > deepest:
            deepest = level
        if isinstance(item, dict):
            stack.extend((child, level + 1) for child in item.values())
        elif isinstance(item, list):
            stack.extend((child, level + 1) for child in item)
    return deepest


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    seen: dict[str, Any] = {}
    for key, value in pairs:
        if key in seen:
            raise SuiteError("suite_duplicate_key")
        seen[key] = value
    return seen


def _decode(data: bytes) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise SuiteError("suite_invalid_utf8") from None


def _reject_constant(value: str) -> Any:
    """`NaN`, `Infinity` and `-Infinity` are not JSON and never reach a schema."""
    raise SuiteError("suite_invalid_json")


def _reject_surrogate_string(value: str) -> None:
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise SuiteError("suite_unpaired_surrogate") from None


def _reject_surrogates(document: Any) -> None:
    """Reject a lone surrogate in any decoded key or value, which a pre-parse encode misses.

    `json.loads` turns `"\\ud800"` into one str holding an unpaired surrogate; the document's
    own bytes encode perfectly, so only the decoded strings can show it.
    """
    stack: list[Any] = [document]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            for key, value in item.items():
                _reject_surrogate_string(key)
                stack.append(value)
        elif isinstance(item, list):
            stack.extend(item)
        elif isinstance(item, str):
            _reject_surrogate_string(item)


def _parse(text: str) -> Any:
    """Parse the single buffer the digest covered, with bounded failure modes.

    Duplicate keys, non-finite constants and runaway nesting each get their own safe
    preflight reason instead of an exception that names a component.
    """
    try:
        return json.loads(text, object_pairs_hook=_no_duplicate_keys, parse_constant=_reject_constant)
    except SuiteError:
        raise
    except RecursionError:
        raise SuiteError("suite_too_deep") from None
    except (json.JSONDecodeError, UnicodeError):
        raise SuiteError("suite_invalid_json") from None


def _shape(document: Any) -> list[Any]:
    """Cheap structural checks before the schema pass, so the reason is specific."""
    if not isinstance(document, dict):
        raise SuiteError("suite_invalid_envelope")
    if document.get("schemaVersion") != 1:
        raise SuiteError("suite_invalid_envelope")
    cases = document.get("cases")
    if not isinstance(cases, list):
        raise SuiteError("suite_invalid_envelope")
    if not 1 <= len(cases) <= MAX_CASES:
        raise SuiteError("suite_case_count")
    for entry in cases:
        if not isinstance(entry, dict):
            raise SuiteError("suite_invalid_envelope")
        turns = entry.get("turns")
        if turns is None:
            continue
        if not isinstance(turns, list):
            raise SuiteError("suite_invalid_envelope")
        if not MIN_TURNS <= len(turns) <= MAX_TURNS:
            raise SuiteError("suite_turn_count")
        for turn in turns:
            if not isinstance(turn, dict):
                raise SuiteError("suite_invalid_envelope")
            text = turn.get("text")
            if not isinstance(text, str):
                raise SuiteError("suite_invalid_envelope")
            if not text.strip():
                raise SuiteError("suite_blank_message")
            if len(text.encode("utf-8")) > MAX_MESSAGE_BYTES:
                raise SuiteError("suite_message_too_long")
    return cases


def load_suite(
    path: str,
    *,
    expected_sha256: str,
    catalog: Any,
    view: Any,
    contracts: Any,
) -> Suite:
    """Admit one suite and expand it to case plans. Refuses before any candidate runs."""
    if len(expected_sha256) != 64 or any(character not in "0123456789abcdef" for character in expected_sha256):
        raise SuiteError("suite_sha256_mismatch")
    opened = _read(path)
    if opened.digest != expected_sha256:
        raise SuiteError("suite_sha256_mismatch")
    document = _parse(_decode(opened.data))
    _reject_surrogates(document)
    if _depth(document) > MAX_DEPTH:
        raise SuiteError("suite_too_deep")
    cases = _shape(document)
    problems = view.validate(document, "simulation-suite")
    if problems:
        raise SuiteError("suite_invalid_envelope")
    if str(document.get("catalog")) != catalog.catalog_id:
        raise SuiteError("suite_invalid_envelope")

    planned: list[CasePlan] = []
    for ordinal, entry in enumerate(cases, start=1):
        planned.append(_plan(ordinal, entry, catalog=catalog, view=view, contracts=contracts))
    return Suite(digest=opened.digest, cases=tuple(planned))


def _plan(
    ordinal: int,
    entry: dict[str, Any],
    *,
    catalog: Any,
    view: Any,
    contracts: Any,
) -> CasePlan:
    source = str(entry["source"])
    if source == "defensive_fixture":
        scenario = str(entry["scenario"])
        definitions = catalog.scenarios
        if scenario not in definitions:
            raise SuiteError("suite_unknown_scenario")
        definition = dict(definitions[scenario])
        profile_name = str(definition["profile"])
        fixed = list(definition["turns"])
        turns = _inbound_turns(
            catalog=catalog,
            contracts=contracts,
            profile_name=profile_name,
            ordinal=ordinal,
            texts=[str(turn["text"]) for turn in fixed],
            expects=[str(turn["expect"]) for turn in fixed],
        )
        _check_expectations(turns, catalog, positive_only=False)
        return CasePlan(
            case_id=f"suite-{ordinal}", source=source, profile=profile_name, scenario=scenario, turns=turns
        )

    if entry.get("unsupported") is True:
        if source != UNSUPPORTED_SOURCE:
            raise SuiteError("suite_invalid_envelope")
        return CasePlan(case_id=f"suite-{ordinal}", source=source, profile=None, scenario=None, turns=())

    if source not in TEXT_SOURCES:
        raise SuiteError("suite_invalid_envelope")
    profile_name = str(entry["profile"])
    if profile_name != "verified_booking":
        raise SuiteError("suite_unknown_profile")
    supplied = list(entry["turns"])
    turns = _inbound_turns(
        catalog=catalog,
        contracts=contracts,
        profile_name=profile_name,
        ordinal=ordinal,
        texts=[str(turn["text"]) for turn in supplied],
        expects=[str(turn["expect"]) for turn in supplied],
    )
    _check_expectations(turns, catalog, positive_only=True)
    return CasePlan(case_id=f"suite-{ordinal}", source=source, profile=profile_name, scenario=None, turns=turns)


def _inbound_turns(
    *,
    catalog: Any,
    contracts: Any,
    profile_name: str,
    ordinal: int,
    texts: list[str],
    expects: list[str],
) -> tuple[TurnPlan, ...]:
    """One validated inbound document per turn, from the pinned installed fixture.

    A defensive row gets exactly the same treatment as a supplied one: the fixed text still
    flows through the shared inbound contract into its own synthetic message identity, so a
    scenario cannot carry a message the contract would refuse.
    """
    profile = catalog.profile(profile_name)
    turns: list[TurnPlan] = []
    for index, (text, expect) in enumerate(zip(texts, expects), start=1):
        document = catalog.inbound_document(profile=profile, ordinal=ordinal, turn=index, text=text)
        if contracts.validate(document, "inbound-message"):
            raise SuiteError("suite_invalid_envelope")
        turns.append(TurnPlan(text=text, expect=expect, inbound=document))
    return tuple(turns)


def _check_expectations(turns: tuple[TurnPlan, ...], catalog: Any, *, positive_only: bool) -> None:
    for turn in turns:
        if positive_only and turn.expect not in POSITIVE_EXPECTATIONS:
            raise SuiteError("suite_unknown_expectation")
        try:
            catalog.expectation(turn.expect)
        except HarnessError:
            raise SuiteError("suite_unknown_expectation") from None
