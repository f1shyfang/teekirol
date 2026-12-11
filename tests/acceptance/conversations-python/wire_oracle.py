"""Independent reading of the Conversations wire, at the transport entry of one client.

The installed SDK already refuses a body or a status outside the published
contract, but it does so *after* it has read, classified and projected an answer,
and it says nothing about the headers a response must carry. This module is the
separate reading the mounted journey holds beside it, so the same answer is judged
twice, independently, at the only place where nothing is lost yet: the transport
entry, immediately after the complete response has been read and before any answer
is dropped, projected or summarised.

What it is, and what it is not:

* it is derived from the installed OpenAPI artifact. Every expectation here — the
  operation a request names, the statuses an operation declares, the headers a
  response requires, the body schema, and the closed error-code enum with the
  status each code maps to — arrives as the bundle the harness builds from the
  artifact bytes an installation really ships, never from a table kept beside it
  and never from the client under test;
* the request half reuses the first batch's independent request-target oracle,
  :mod:`prepared_targets`. The page query grammar a target has to satisfy, the
  strict once-only percent decoder and the refusal of a key that is not
  ``limit``/``cursor`` are the ones that module already owns, so a target the
  installed client prepares is read by the same reference reading the phase 3
  contract group used;
* it opens no socket, starts no process, reads no file other than the vectors
  ``prepared_targets`` owns, and prints nothing. It returns bounded issue labels
  (``status=404``, ``header=location``, ``body.error.code``) and never a value, a
  text, a token or a byte of a response.

A response whose status is not declared, whose required header is absent, whose
body is not strict JSON or does not satisfy the declared schema, or whose error
code is outside the declared enum for that status is an *issue*: the caller counts
them and fails the lane on the first non-empty set.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from types import MappingProxyType
from typing import Final, Mapping, Sequence

import prepared_targets

#: How many issues one answer may report; the rest are dropped so a log stays bounded.
MAX_ISSUES: Final[int] = 6

#: How deep one body is walked before the reading gives up rather than recursing.
MAX_DEPTH: Final[int] = 40

#: The one path prefix every operation of this surface is mounted under.
BASE_SEGMENTS: Final[tuple[str, ...]] = ("v1", "conversations")

#: The operations the artifact declares, each with the method and the exact suffix
#: segments its path carries. A slot segment is one opaque path identifier.
OPERATIONS: Final[Mapping[str, tuple[str, tuple[str, ...]]]] = MappingProxyType(
    {
        "startConversation": ("POST", ()),
        "sendMessage": ("POST", ("{C}", "messages")),
        "retryMessage": ("POST", ("{C}", "messages", "{M}", "retry")),
        "getConversation": ("GET", ("{C}",)),
        "listMessages": ("GET", ("{C}", "messages")),
        "submitVerification": ("POST", ("{C}", "verification")),
        "retryVerification": (
            "POST",
            ("{C}", "verification", "{H}", "submissions", "{S}", "retry"),
        ),
        "requestHandoff": ("POST", ("{C}", "handoff")),
    }
)

_SLOTS: Final[frozenset[str]] = frozenset({"{C}", "{M}", "{H}", "{S}"})

#: The operations the contract declares as carrying zero body bytes: both reads and
#: both bodyless retries. Everything else is a body route.
BODYLESS_OPERATIONS: Final[frozenset[str]] = frozenset(
    {"retryMessage", "retryVerification", "getConversation", "listMessages"}
)

_JSON_TYPES: Final[Mapping[str, tuple[type, ...]]] = MappingProxyType(
    {
        "object": (dict,),
        "array": (list,),
        "string": (str,),
        "boolean": (bool,),
        "null": (type(None),),
    }
)


class WireOracleError(ValueError):
    """The bundle this oracle was given is not one it can read."""


def classify(method: str, path: str) -> str:
    """Return the artifact's operation id for one method and path, or ``unknown``.

    Both halves are needed — ``POST .../messages`` is the send and ``GET
    .../messages`` is the page — and a suffix outside the eight is ``unknown``
    rather than the nearest operation.
    """

    if not isinstance(method, str) or not isinstance(path, str):
        return "unknown"
    segments = path.split("/")
    if not segments or segments[0] != "":
        return "unknown"
    parts = segments[1:]
    if parts[:2] != list(BASE_SEGMENTS):
        return "unknown"
    rest = parts[2:]
    for name, (declared_method, pattern) in OPERATIONS.items():
        if declared_method != method.upper() or len(pattern) != len(rest):
            continue
        named = True
        for expected, actual in zip(pattern, rest):
            if expected in _SLOTS:
                if actual == "":
                    named = False
                    break
                continue
            if expected != actual:
                named = False
                break
        if named:
            return name
    return "unknown"


def _strict_json(body: bytes) -> object:
    """Parse one body as strict JSON, refusing a repeated object member."""

    def refuse_repeats(pairs: list[tuple[str, object]]) -> dict[str, object]:
        seen: set[str] = set()
        for key, _value in pairs:
            if key in seen:
                raise WireOracleError("a repeated member")
            seen.add(key)
        return dict(pairs)

    return json.loads(body.decode("utf-8"), object_pairs_hook=refuse_repeats)


def _is_instant(text: str) -> bool:
    """True when one string reads as an offset-bearing RFC 3339 instant."""

    if not isinstance(text, str) or not text:
        return False
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None


def _matches(issued: list[str], label: str, issues: list[str]) -> bool:
    return any(value.strip() != "" for value in issued) or issues.append(label)


class WireContract:
    """The installed artifact's own facts, as the wire reading applies them."""

    def __init__(self, bundle: Mapping[str, object]) -> None:
        if not isinstance(bundle, Mapping):
            raise WireOracleError("the bundle is not one mapping")
        operations = bundle.get("operations")
        codes = bundle.get("errorCodeStatus")
        schemas = bundle.get("schemas")
        if not isinstance(operations, Mapping) or not isinstance(codes, Mapping):
            raise WireOracleError("the bundle declares no operations or no code map")
        if not isinstance(schemas, Mapping) or not schemas:
            raise WireOracleError("the bundle declares no schemas")
        declared: dict[str, Mapping[str, object]] = {}
        for name, operation in operations.items():
            if not isinstance(operation, Mapping):
                raise WireOracleError(f"the operation {name} is not one mapping")
            if not isinstance(operation.get("responses"), Mapping):
                raise WireOracleError(f"the operation {name} declares no answers")
            declared[str(name)] = operation
        statuses: dict[str, int] = {}
        for code, status in codes.items():
            if not isinstance(code, str) or not isinstance(status, int):
                raise WireOracleError("a code maps to something that is not a status")
            statuses[code] = status
        self._operations = MappingProxyType(declared)
        self._codes = MappingProxyType(statuses)
        self._schemas = MappingProxyType({str(name): node for name, node in schemas.items()})

    @property
    def operation_names(self) -> tuple[str, ...]:
        return tuple(self._operations)

    def declares(self, operation: str) -> bool:
        return operation in self._operations

    def success_status(self, operation: str) -> int | None:
        answer = self._operations.get(operation)
        if answer is None:
            return None
        status = answer.get("successStatus")
        return status if isinstance(status, int) else None

    def _answer(self, operation: str, status: int) -> Mapping[str, object] | None:
        answer = self._operations.get(operation)
        if answer is None:
            return None
        responses = answer.get("responses")
        if not isinstance(responses, Mapping):
            return None
        declared = responses.get(str(status))
        return declared if isinstance(declared, Mapping) else None

    # -------------------------------------------------------------- request half

    def check_request(
        self, operation: str, raw_target: str, content_length: int
    ) -> list[str]:
        """Judge one dispatched request: its operation, its query and its body.

        ``raw_target`` is the exact request target (path and query) the client put
        on the wire, and ``content_length`` the bytes it carried.
        """

        issues: list[str] = []
        if not self.declares(operation):
            issues.append("operation")
            return issues
        _path, separator, _suffix = raw_target.partition("?")
        if separator != "":
            if operation != "listMessages":
                issues.append("query")
            else:
                try:
                    prepared_targets.parse_target(raw_target)
                except prepared_targets.VectorError:
                    issues.append("query")
        if operation in BODYLESS_OPERATIONS and content_length != 0:
            issues.append(f"body={content_length}")
        if operation not in BODYLESS_OPERATIONS and content_length == 0:
            issues.append("body")
        return issues[:MAX_ISSUES]

    # ------------------------------------------------------------- response half

    def check_response(
        self,
        operation: str,
        status: int,
        header_values: Mapping[str, Sequence[str]],
        body: bytes,
    ) -> list[str]:
        """Judge one completed response: status, required headers, body and code enum."""

        issues: list[str] = []
        answer = self._answer(operation, status)
        if answer is None:
            issues.append("operation" if not self.declares(operation) else f"status={status}")
            return issues
        for header in answer.get("requiredHeaders") or ():
            if not isinstance(header, str):
                continue
            _matches(list(header_values.get(header.lower(), ())), f"header={header}", issues)
        content_type = list(header_values.get("content-type", ()))
        if not any(value.lower().startswith("application/json") for value in content_type):
            issues.append("content-type")
        try:
            payload = _strict_json(body)
        except (WireOracleError, UnicodeDecodeError, json.JSONDecodeError):
            issues.append("body")
            return issues[:MAX_ISSUES]
        schema = answer.get("schema")
        _validate(payload, schema, self._schemas, "body", issues)
        allowed = [code for code in (answer.get("inlineCodes") or ()) if isinstance(code, str)]
        if allowed:
            self._check_error_code(payload, status, allowed, header_values, issues)
        return issues[:MAX_ISSUES]

    def _check_error_code(
        self,
        payload: object,
        status: int,
        allowed: list[str],
        header_values: Mapping[str, Sequence[str]],
        issues: list[str],
    ) -> None:
        """One refusal carries a declared code, the mapped status and its request id."""

        envelope = payload.get("error") if isinstance(payload, dict) else None
        if not isinstance(envelope, dict):
            issues.append("body.error")
            return
        code = envelope.get("code")
        if not isinstance(code, str) or code not in allowed:
            issues.append("body.error.code")
            return
        if self._codes.get(code) != status:
            issues.append(f"code-status={code}")
        request_id = envelope.get("requestId")
        issued = list(header_values.get("x-request-id", ()))
        if not isinstance(request_id, str) or len(issued) != 1 or issued[0] != request_id:
            issues.append("body.error.requestId")


def _resolve(node: object, schemas: Mapping[str, object]) -> object:
    """Follow one ``$ref`` inside the bundle, or refuse a reference it cannot read."""

    current = node
    seen: set[str] = set()
    while isinstance(current, dict) and isinstance(current.get("$ref"), str):
        reference = current["$ref"]
        if reference in seen:
            raise WireOracleError("a reference resolves to itself")
        seen.add(reference)
        name = reference.rsplit("/", 1)[-1]
        target = schemas.get(name)
        if target is None:
            raise WireOracleError("a reference names nothing the bundle declares")
        current = target
    return current


def _type_matches(value: object, declared: str) -> bool:
    if declared == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if declared == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    expected = _JSON_TYPES.get(declared)
    if expected is None:
        raise WireOracleError(f"the artifact declares an unread type {declared}")
    return isinstance(value, expected)


def _validate(
    value: object,
    node: object,
    schemas: Mapping[str, object],
    where: str,
    issues: list[str],
    depth: int = 0,
) -> None:
    """Walk one body value through one declared schema node, collecting bounded issues."""

    if len(issues) >= MAX_ISSUES:
        return
    if depth > MAX_DEPTH:
        issues.append(f"{where}.depth")
        return
    if node is None:
        return
    if not isinstance(node, dict):
        raise WireOracleError(f"{where} is not one schema node")
    if isinstance(node.get("$ref"), str):
        _validate(value, _resolve(node, schemas), schemas, where, issues, depth + 1)
        return
    branches = node.get("allOf")
    if isinstance(branches, list):
        for branch in branches:
            _validate(value, branch, schemas, where, issues, depth + 1)
    alternatives = node.get("anyOf")
    if isinstance(alternatives, list):
        satisfied = False
        for branch in alternatives:
            attempt: list[str] = []
            _validate(value, branch, schemas, where, attempt, depth + 1)
            if not attempt:
                satisfied = True
                break
        if not satisfied:
            issues.append(f"{where}.anyOf")
    declared = node.get("type")
    if isinstance(declared, str):
        if not _type_matches(value, declared):
            issues.append(f"{where}.type")
            return
    elif isinstance(declared, list):
        if not any(isinstance(one, str) and _type_matches(value, one) for one in declared):
            issues.append(f"{where}.type")
            return
    allowed = node.get("enum")
    if isinstance(allowed, list) and value not in allowed:
        issues.append(f"{where}.enum")
    if "const" in node and value != node["const"]:
        issues.append(f"{where}.const")
    pattern = node.get("pattern")
    if isinstance(pattern, str) and isinstance(value, str) and re.search(pattern, value) is None:
        issues.append(f"{where}.pattern")
    if isinstance(value, str):
        minimum = node.get("minLength")
        maximum = node.get("maxLength")
        if isinstance(minimum, int) and len(value) < minimum:
            issues.append(f"{where}.minLength")
        if isinstance(maximum, int) and len(value) > maximum:
            issues.append(f"{where}.maxLength")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        floor = node.get("minimum")
        ceiling = node.get("maximum")
        if isinstance(floor, (int, float)) and value < floor:
            issues.append(f"{where}.minimum")
        if isinstance(ceiling, (int, float)) and value > ceiling:
            issues.append(f"{where}.maximum")
    if isinstance(value, dict):
        properties = node.get("properties")
        declared_properties = properties if isinstance(properties, dict) else {}
        required = node.get("required")
        if isinstance(required, list):
            for name in required:
                if isinstance(name, str) and name not in value:
                    issues.append(f"{where}.{name}.missing")
        for name, member in value.items():
            declared_member = declared_properties.get(name)
            if declared_member is not None:
                _validate(member, declared_member, schemas, f"{where}.{name}", issues, depth + 1)
                continue
            extra = node.get("additionalProperties")
            if extra is False:
                issues.append(f"{where}.{name}.undeclared")
            elif isinstance(extra, dict):
                _validate(member, extra, schemas, f"{where}.{name}", issues, depth + 1)
    if isinstance(value, list):
        items = node.get("items")
        if isinstance(items, dict) or isinstance(items, list):
            for index, member in enumerate(value):
                _validate(member, items, schemas, f"{where}[{index}]", issues, depth + 1)
