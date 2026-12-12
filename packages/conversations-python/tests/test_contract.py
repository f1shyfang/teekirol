"""The provisional contract oracle for the installed Conversations Python SDK.

This module is the phase 3 exit gate. It is selected on its own::

    "$DEV_PY" -I -m pytest \\
        "$REPO/packages/conversations-python/tests/test_contract.py" \\
        -k test_provisional_contract

Every test here starts with ``test_provisional_contract`` so that filter selects
the whole group, including its parametrized cases, and nothing else. The group
uses only the installed Python SDK (with the ``httpx`` transport from its own
runtime closure, driven as an in-process mock), the locked pytest and PyYAML,
the frozen authoritative artifact and the fixed vectors under
``tests/acceptance/conversations-python/``. Every identifier, timestamp, cursor,
body byte and credential below is written out in this file: none is imported
from a sibling suite or produced by the SDK's serializer.

What it establishes, and against what:

* the frozen input is the artifact the specification pins: exact Git blob,
  SHA-256 and byte count, loaded through a safe YAML loader that refuses a
  repeated mapping key, with every local ``$ref`` resolved by the resolver below;
* the eight published operations with their verbs, path templates, required
  scopes, request media, declared parameters, sole success status, response
  headers and closed error code/status matrix per route;
* the exact request and response shapes: the closed request objects, the success
  bodies' required members, and the closed enums the frozen records carry;
* the installed artifact resource is byte-for-byte the frozen input and the
  installed distribution's own RECORD carries that artifact digest;
* the four prepared page-query targets are compared as literal complete request
  target bytes captured at transport entry, and read back separately through an
  independent once-only percent decoder as a reference reading only;
* the Python client's cursor rules: a nonempty Unicode scalar string on the way
  in, an empty or malformed ``nextCursor`` refused on the way out;
* the successful projections and the refusal properties of every published
  code/status pair, through ordinary in-process mock transports.

What it deliberately does not do, and therefore cannot credit: it runs no Node
client, no compiled server decoder, no server transport and no mounted query, so
it supplies no decoder observation and makes no cross-language or final parity
claim. The frozen pin's known differences are recorded here as written baseline
facts only; phase 5 owns the external ``package`` group and phase 6 owns the
accepted-contract group.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import importlib.metadata
import importlib.util
import json
import re
import sys
from dataclasses import dataclass, fields
from pathlib import Path
from types import MappingProxyType
from typing import (
    Any,
    Callable,
    Coroutine,
    Final,
    Iterator,
    Mapping,
    TypeVar,
    get_args,
)

import httpx
import pytest
import yaml  # type: ignore[import-untyped]  # the locked closure ships no stubs

import teekirol_conversations
from teekirol_conversations import (
    Challenge,
    ConversationAccess,
    ConversationHandoff,
    ConversationMessage,
    ConversationOperationId,
    ConversationStart,
    ConversationState,
    ConversationsClient,
    ConversationsError,
    ConversationsInputError,
    ConversationsResponseError,
    HandoffResult,
    HandoffStatus,
    MessagePage,
    MessageReceipt,
    MessageRole,
    ReceiptStatus,
    VerificationOutcome,
    VerificationResult,
    VerificationState,
    WireErrorCode,
)
from teekirol_conversations import _contract, errors as sdk_errors

T = TypeVar("T")

#: The group every test in this module is named after, and its only filter.
GROUP: Final[str] = "test_provisional_contract"

#: The artifact's location inside the checkout, kept apart from package resources.
FROZEN_CONTRACT_RELATIVE: Final[str] = "packages/conversations/openapi/v1.yaml"

#: Where the shared synthetic vectors and their adapter live.
ACCEPTANCE_RELATIVE: Final[str] = "tests/acceptance/conversations-python"

# --------------------------------------------------------------------------- #
# Fixed synthetic values
#
# Every expected value of this group is written here and in the vector file.
# Nothing is imported from another test module, so a change to a sibling suite
# cannot move a contract expectation, and no value is produced by the SDK's own
# serializer, an encoder under test or a server component.
# --------------------------------------------------------------------------- #

#: One origin. TLS is required and the mock transport never opens a socket.
BASE_URL: Final[str] = "https://partner.example"

#: The conversation, start key, client message, challenge and submission IDs.
CONVERSATION_ID: Final[str] = "3f9c1b62-7d84-4e51-9a0c-2b6f8e4d7a15"
START_KEY: Final[str] = "0f7d3c21-9b64-4d58-8e2a-5c1f9b7a3d60"
CLIENT_MESSAGE_ID: Final[str] = "7b2e5d94-1c38-4a6f-9d07-3e8b1f4c2a56"
CHALLENGE_ID: Final[str] = "c4d1e8a7-2f93-4b60-a5c8-1d7e3f9b0a42"
SUBMISSION_ID: Final[str] = "9a6f2c58-4d17-4e93-b8a0-6c3d5f1e7b24"

#: Server identifiers keep their spelling, so one appears in both hex cases.
MESSAGE_ID: Final[str] = "2e8b7f31-6a5c-4d02-9f4b-8e1a3c7d560f"
MESSAGE_ID_UPPER: Final[str] = MESSAGE_ID.upper()
REQUEST_ID: Final[str] = "6c1a9d47-3e58-4b02-8f7a-2d9e4b6c1f35"
OTHER_REQUEST_ID: Final[str] = "b3f7e2a9-5c14-4d86-9e0a-7f2b8c3d1e64"

#: Exact millisecond UTC instants, returned unchanged by the records.
CREATED_AT: Final[str] = "2025-03-04T11:22:33.104Z"
ACCEPTED_AT: Final[str] = "2025-03-04T11:22:41.782Z"
EXPIRES_AT: Final[str] = "2025-03-04T11:27:33.104Z"

#: One opaque page cursor. The SDK never inspects it.
CURSOR: Final[str] = "v1.Qm4t9Zx2Lr7Vb1Nc8H"

#: One synthetic message and one synthetic proof code.
TEXT: Final[str] = "My card was declined twice this morning."
PROOF_CODE: Final[str] = "482913"

#: One synthetic credential and subject for the mock transport.
TOKEN: Final[str] = "tkc_d21c6b8f-4a53-4e07-9b1d-3f8a7c2e5d90." + "A" * 43
SUBJECT: Final[str] = "partner-alias_9f3c2a"

#: The header names the SDK contributes, in the order it adds them.
SDK_HEADER_NAMES: Final[tuple[str, ...]] = (
    "accept",
    "authorization",
    "x-teekirol-subject",
    "content-type",
    "idempotency-key",
)


# --------------------------------------------------------------------------- #
# Checkout locations
# --------------------------------------------------------------------------- #


def _repository_root() -> Path:
    """Find the checkout that carries both the frozen artifact and the vectors."""

    for candidate in Path(__file__).resolve().parents:
        if (candidate / FROZEN_CONTRACT_RELATIVE).is_file() and (
            candidate / ACCEPTANCE_RELATIVE
        ).is_dir():
            return candidate
    raise RuntimeError(
        "the checkout root carrying the frozen contract and the acceptance vectors"
        " could not be located"
    )


#: The checkout root, found from this file rather than from the working directory.
REPOSITORY_ROOT: Final[Path] = _repository_root()

#: The frozen authoritative artifact, addressed explicitly and never through the
#: installed package's own resources.
FROZEN_CONTRACT_PATH: Final[Path] = REPOSITORY_ROOT / FROZEN_CONTRACT_RELATIVE

#: The frozen artifact's bytes, read once.
FROZEN_CONTRACT_BYTES: Final[bytes] = FROZEN_CONTRACT_PATH.read_bytes()


def _load_adapter() -> Any:
    """Load the prepared-target adapter from its explicit checkout path."""

    path = REPOSITORY_ROOT / ACCEPTANCE_RELATIVE / "prepared_targets.py"
    spec = importlib.util.spec_from_file_location("conversations_prepared_targets", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"the prepared-target adapter at {path} could not be loaded")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


ADAPTER: Final[Any] = _load_adapter()

#: The four fixed prepared targets, in vector order.
PREPARED_TARGETS: Final[tuple[Any, ...]] = ADAPTER.prepared_targets()

#: The one fixed UUIDv4 every prepared target carries.
VECTOR_CONVERSATION_ID: Final[str] = ADAPTER.conversation_id()


# --------------------------------------------------------------------------- #
# Loading the frozen artifact
# --------------------------------------------------------------------------- #


class _UniqueKeySafeLoader(yaml.SafeLoader):  # type: ignore[misc]  # untyped base
    """PyYAML's safe loader with repeated mapping keys refused.

    Only the mapping tag is extended, so no other tag can resolve to a Python
    object. A half-read contract would turn a parity assertion into a tautology,
    so a repeated key stops the load instead of silently keeping its last value.
    """


def _construct_unique_mapping(
    loader: _UniqueKeySafeLoader, node: yaml.MappingNode, deep: bool = False
) -> Any:
    loader.flatten_mapping(node)
    seen: set[Any] = set()
    for key_node, _value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        try:
            repeated = key in seen
        except TypeError:
            raise yaml.constructor.ConstructorError(
                "while constructing a mapping",
                node.start_mark,
                "found an unhashable key",
                key_node.start_mark,
            ) from None
        if repeated:
            raise yaml.constructor.ConstructorError(
                "while constructing a mapping",
                node.start_mark,
                "found a repeated key %r" % (key,),
                key_node.start_mark,
            )
        seen.add(key)
    return yaml.SafeLoader.construct_mapping(loader, node, deep=deep)


_UniqueKeySafeLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping
)


def _load_contract(raw: bytes) -> Mapping[str, Any]:
    """Load one artifact, refusing a repeated key and a non-mapping document."""

    loaded = yaml.load(raw, Loader=_UniqueKeySafeLoader)
    if not isinstance(loaded, dict):
        raise ValueError("an OpenAPI artifact must be a mapping")
    return loaded


class _Resolver:
    """Resolve local ``#/...`` references against one loaded document."""

    def __init__(self, document: Mapping[str, Any]) -> None:
        self._document = document

    def pointer(self, reference: Any) -> Any:
        """Return the node one local JSON pointer names."""

        if not isinstance(reference, str) or not reference.startswith("#/"):
            raise KeyError(f"only a local reference resolves: {reference!r}")
        node: Any = self._document
        for token in reference[2:].split("/"):
            token = token.replace("~1", "/").replace("~0", "~")
            if isinstance(node, Mapping):
                if token not in node:
                    raise KeyError(f"the reference {reference!r} does not resolve")
                node = node[token]
            elif isinstance(node, list):
                node = node[int(token)]
            else:
                raise KeyError(f"the reference {reference!r} does not resolve")
        return node

    def resolve(self, node: Any) -> Mapping[str, Any]:
        """Follow references until one object is reached."""

        steps = 0
        while isinstance(node, Mapping) and "$ref" in node:
            node = self.pointer(node["$ref"])
            steps += 1
            if steps > 32:
                raise KeyError("a reference cycle was reached")
        if not isinstance(node, Mapping):
            raise KeyError("the reference does not resolve to an object")
        return node

    def schema(self, name: str) -> Mapping[str, Any]:
        """Return one named schema, resolved."""

        return self.resolve({"$ref": f"#/components/schemas/{name}"})

    def iter_references(self, node: Any) -> Iterator[str]:
        """Yield every local ``$ref`` string of a document subtree, in order."""

        if isinstance(node, Mapping):
            for key, value in node.items():
                if key == "$ref" and isinstance(value, str):
                    yield value
                    continue
                yield from self.iter_references(value)
        elif isinstance(node, list):
            for entry in node:
                yield from self.iter_references(entry)


def _reference_name(reference: Any) -> str:
    """Return the last pointer token of one local reference."""

    if not isinstance(reference, str):
        raise KeyError(f"not a reference: {reference!r}")
    return reference.rsplit("/", 1)[-1]


# --------------------------------------------------------------------------- #
# Derived operations
# --------------------------------------------------------------------------- #


@dataclass(frozen=True, slots=True)
class _Route:
    """One published operation, read from the artifact."""

    operation: str
    method: str
    template: str
    scopes: tuple[str, ...]
    request_media: str
    parameters: tuple[str, ...]
    success_status: int
    success_schema: str
    success_headers: tuple[str, ...]
    error_codes: Mapping[int, tuple[str, ...]]
    response_headers: Mapping[int, tuple[str, ...]]


def _declared_codes(resolver: _Resolver, response: Mapping[str, Any]) -> tuple[str, ...]:
    """Return the error codes one response component declares, in order."""

    schema = response.get("content", {}).get("application/json", {}).get("schema", {})
    codes: list[str] = []
    for member in schema.get("allOf", ()):
        error = resolver.resolve(member).get("properties", {}).get("error", {})
        declared = error.get("properties", {}).get("code", {}).get("enum")
        if declared:
            codes.extend(declared)
    return tuple(codes)


def _derive_routes(document: Mapping[str, Any]) -> Mapping[str, _Route]:
    """Read every operation of the artifact into one route record."""

    resolver = _Resolver(document)
    routes: dict[str, _Route] = {}
    for template, item in document["paths"].items():
        for method, operation in item.items():
            if method not in ("get", "post"):
                continue
            operation_id = operation["operationId"]
            parameters = tuple(
                resolver.resolve(parameter)["name"]
                for parameter in operation.get("parameters", ())
            )
            responses: Mapping[str, Any] = operation["responses"]
            successes = [status for status in responses if str(status).startswith("2")]
            if len(successes) != 1:
                raise ValueError(f"{operation_id} must declare one success status")
            success = str(successes[0])
            success_schema = _reference_name(
                responses[success]["content"]["application/json"]["schema"]["$ref"]
            )
            codes: dict[int, tuple[str, ...]] = {}
            headers: dict[int, tuple[str, ...]] = {}
            for status, response in responses.items():
                resolved = resolver.resolve(response)
                codes[int(status)] = _declared_codes(resolver, resolved)
                headers[int(status)] = tuple(sorted((resolved.get("headers") or {})))
            routes[operation_id] = _Route(
                operation=operation_id,
                method=method,
                template=template,
                scopes=tuple(operation["x-teekirol-scopes"]),
                request_media=str(operation["x-teekirol-request-body"]),
                parameters=parameters,
                success_status=int(success),
                success_schema=success_schema,
                success_headers=headers[int(success)],
                error_codes=MappingProxyType(codes),
                response_headers=MappingProxyType(headers),
            )
    return MappingProxyType(routes)


#: The frozen document, loaded with repeated keys refused.
CONTRACT: Final[Mapping[str, Any]] = _load_contract(FROZEN_CONTRACT_BYTES)

#: The local reference resolver for the frozen document.
RESOLVER: Final[_Resolver] = _Resolver(CONTRACT)

#: The eight derived operations, in document order.
ROUTES: Final[Mapping[str, _Route]] = _derive_routes(CONTRACT)


# --------------------------------------------------------------------------- #
# Literal expectations, typed by hand from the approved specification
# --------------------------------------------------------------------------- #

#: Published operationId to its verb and path template.
EXPECTED_OPERATIONS: Final[Mapping[str, tuple[str, str]]] = MappingProxyType(
    {
        "startConversation": ("post", "/v1/conversations"),
        "sendMessage": ("post", "/v1/conversations/{conversationId}/messages"),
        "retryMessage": (
            "post",
            "/v1/conversations/{conversationId}/messages/{clientMessageId}/retry",
        ),
        "getConversation": ("get", "/v1/conversations/{conversationId}"),
        "listMessages": ("get", "/v1/conversations/{conversationId}/messages"),
        "submitVerification": (
            "post",
            "/v1/conversations/{conversationId}/verification",
        ),
        "retryVerification": (
            "post",
            "/v1/conversations/{conversationId}/verification/{challengeId}"
            "/submissions/{submissionId}/retry",
        ),
        "requestHandoff": ("post", "/v1/conversations/{conversationId}/handoff"),
    }
)

#: Required scopes, with the literal ``conversations:`` prefix.
EXPECTED_SCOPES: Final[Mapping[str, tuple[str, ...]]] = MappingProxyType(
    {
        "startConversation": ("conversations:start",),
        "sendMessage": ("conversations:send",),
        "retryMessage": ("conversations:send",),
        "getConversation": ("conversations:read",),
        "listMessages": ("conversations:read",),
        "submitVerification": ("conversations:verify",),
        "retryVerification": ("conversations:verify",),
        "requestHandoff": ("conversations:read", "conversations:send"),
    }
)

#: Declared request entity: JSON, or exactly zero bytes.
EXPECTED_REQUEST_MEDIA: Final[Mapping[str, str]] = MappingProxyType(
    {
        "startConversation": "application/json",
        "sendMessage": "application/json",
        "retryMessage": "zero-bytes",
        "getConversation": "zero-bytes",
        "listMessages": "zero-bytes",
        "submitVerification": "application/json",
        "retryVerification": "zero-bytes",
        "requestHandoff": "application/json",
    }
)

#: Declared parameters, resolved and in document order.
EXPECTED_PARAMETERS: Final[Mapping[str, tuple[str, ...]]] = MappingProxyType(
    {
        "startConversation": ("X-Teekirol-Subject", "Idempotency-Key"),
        "sendMessage": ("conversationId", "X-Teekirol-Subject"),
        "retryMessage": ("conversationId", "clientMessageId", "X-Teekirol-Subject"),
        "getConversation": ("conversationId", "X-Teekirol-Subject"),
        "listMessages": ("conversationId", "X-Teekirol-Subject", "limit", "cursor"),
        "submitVerification": ("conversationId", "X-Teekirol-Subject"),
        "retryVerification": (
            "conversationId",
            "challengeId",
            "submissionId",
            "X-Teekirol-Subject",
        ),
        "requestHandoff": ("conversationId", "X-Teekirol-Subject"),
    }
)

#: The closed request schemas; ``None`` means no request body at all.
EXPECTED_REQUEST_SCHEMAS: Final[Mapping[str, tuple[str, tuple[str, ...]] | None]] = (
    MappingProxyType(
        {
            "startConversation": ("EmptyObjectRequest", ()),
            "sendMessage": ("SendMessageRequest", ("clientMessageId", "text")),
            "retryMessage": None,
            "getConversation": None,
            "listMessages": None,
            "submitVerification": (
                "VerificationRequest",
                ("challengeId", "submissionId", "code"),
            ),
            "retryVerification": None,
            "requestHandoff": ("EmptyObjectRequest", ()),
        }
    )
)

#: Sole success status and schema of each operation.
EXPECTED_SUCCESS: Final[Mapping[str, tuple[int, str]]] = MappingProxyType(
    {
        "startConversation": (201, "ConversationStart"),
        "sendMessage": (202, "Receipt"),
        "retryMessage": (202, "Receipt"),
        "getConversation": (200, "ConversationState"),
        "listMessages": (200, "MessagePage"),
        "submitVerification": (200, "VerificationResult"),
        "retryVerification": (200, "VerificationResult"),
        "requestHandoff": (200, "Handoff"),
    }
)

#: Required members of every response schema this contract declares.
EXPECTED_RESPONSE_MEMBERS: Final[Mapping[str, tuple[str, ...]]] = MappingProxyType(
    {
        "ConversationStart": ("conversationId", "createdAt"),
        "Receipt": (
            "conversationId",
            "clientMessageId",
            "messageId",
            "acceptedAt",
            "status",
        ),
        "ConversationState": (
            "conversationId",
            "createdAt",
            "access",
            "verificationState",
            "challenge",
            "retrySubmissionId",
            "handoff",
        ),
        "Challenge": ("challengeId", "expiresAt"),
        "MessagePage": ("messages", "nextCursor"),
        "Message": ("messageId", "role", "createdAt", "text"),
        "VerificationResult": ("outcome",),
        "Handoff": ("status",),
    }
)

#: The closed enums, and the SDK alias that must carry exactly the same members.
EXPECTED_ENUMS: Final[Mapping[str, tuple[tuple[str, ...], Any]]] = MappingProxyType(
    {
        "AccessEnum": (("empty", "locked", "verified"), ConversationAccess),
        "VerificationStateEnum": (
            (
                "none",
                "issuing",
                "answerable",
                "checking",
                "verified",
                "locked",
                "expired",
                "unavailable",
            ),
            VerificationState,
        ),
        "MessageRoleEnum": (("customer", "assistant", "adviser"), MessageRole),
        "HandoffStatusEnum": (
            ("requested", "accepted", "in_progress", "completed", "cancelled"),
            HandoffStatus,
        ),
        "VerificationOutcomeEnum": (
            ("verified", "mismatched", "locked", "expired"),
            VerificationOutcome,
        ),
    }
)

#: The published code/status map, typed by hand.
EXPECTED_CODE_STATUS: Final[Mapping[str, int]] = MappingProxyType(
    {
        "invalid_request": 400,
        "invalid_cursor": 400,
        "invalid_credential": 401,
        "insufficient_scope": 403,
        "verification_required": 403,
        "not_found": 404,
        "message_conflict": 409,
        "intake_not_committed": 409,
        "replay_unavailable": 409,
        "verification_unavailable": 409,
        "handoff_closed": 409,
        "turn_pending": 409,
        "payload_too_large": 413,
        "unsupported_media_type": 415,
        "content_refused": 422,
        "rate_limited": 429,
        "temporarily_unavailable": 503,
    }
)

#: Every declared response status of each operation, with its error codes. The
#: success status carries no code because its body is not an error envelope.
EXPECTED_ROUTE_STATUSES: Final[Mapping[str, Mapping[int, tuple[str, ...]]]] = (
    MappingProxyType(
        {
            "startConversation": MappingProxyType(
                {
                    201: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope",),
                    409: ("replay_unavailable",),
                    413: ("payload_too_large",),
                    415: ("unsupported_media_type",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "sendMessage": MappingProxyType(
                {
                    202: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope",),
                    404: ("not_found",),
                    409: (
                        "message_conflict",
                        "turn_pending",
                        "replay_unavailable",
                        "verification_unavailable",
                    ),
                    413: ("payload_too_large",),
                    415: ("unsupported_media_type",),
                    422: ("content_refused",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "retryMessage": MappingProxyType(
                {
                    202: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope",),
                    404: ("not_found",),
                    409: ("intake_not_committed", "replay_unavailable"),
                    413: ("payload_too_large",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "getConversation": MappingProxyType(
                {
                    200: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope",),
                    404: ("not_found",),
                    413: ("payload_too_large",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "listMessages": MappingProxyType(
                {
                    200: (),
                    400: ("invalid_request", "invalid_cursor"),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope", "verification_required"),
                    404: ("not_found",),
                    413: ("payload_too_large",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "submitVerification": MappingProxyType(
                {
                    200: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope",),
                    404: ("not_found",),
                    409: ("verification_unavailable",),
                    413: ("payload_too_large",),
                    415: ("unsupported_media_type",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "retryVerification": MappingProxyType(
                {
                    200: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope",),
                    404: ("not_found",),
                    409: ("verification_unavailable",),
                    413: ("payload_too_large",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
            "requestHandoff": MappingProxyType(
                {
                    200: (),
                    400: ("invalid_request",),
                    401: ("invalid_credential",),
                    403: ("insufficient_scope", "verification_required"),
                    404: ("not_found",),
                    409: ("handoff_closed",),
                    413: ("payload_too_large",),
                    415: ("unsupported_media_type",),
                    429: ("rate_limited",),
                    503: ("temporarily_unavailable",),
                }
            ),
        }
    )
)

#: The exact complete request target of each operation, from the fixed IDs.
EXPECTED_TARGETS: Final[Mapping[str, bytes]] = MappingProxyType(
    {
        "startConversation": b"/v1/conversations",
        "sendMessage": f"/v1/conversations/{CONVERSATION_ID}/messages".encode(),
        "retryMessage": (
            f"/v1/conversations/{CONVERSATION_ID}/messages/{CLIENT_MESSAGE_ID}/retry"
        ).encode(),
        "getConversation": f"/v1/conversations/{CONVERSATION_ID}".encode(),
        "listMessages": f"/v1/conversations/{CONVERSATION_ID}/messages".encode(),
        "submitVerification": (
            f"/v1/conversations/{CONVERSATION_ID}/verification"
        ).encode(),
        "retryVerification": (
            f"/v1/conversations/{CONVERSATION_ID}/verification/{CHALLENGE_ID}"
            f"/submissions/{SUBMISSION_ID}/retry"
        ).encode(),
        "requestHandoff": f"/v1/conversations/{CONVERSATION_ID}/handoff".encode(),
    }
)

#: The exact entity bytes of each operation: literal, never serialized here.
EXPECTED_ENTITIES: Final[Mapping[str, bytes]] = MappingProxyType(
    {
        "startConversation": b"{}",
        "sendMessage": (
            b'{"clientMessageId":"7b2e5d94-1c38-4a6f-9d07-3e8b1f4c2a56",'
            b'"text":"My card was declined twice this morning."}'
        ),
        "retryMessage": b"",
        "getConversation": b"",
        "listMessages": b"",
        "submitVerification": (
            b'{"challengeId":"c4d1e8a7-2f93-4b60-a5c8-1d7e3f9b0a42",'
            b'"submissionId":"9a6f2c58-4d17-4e93-b8a0-6c3d5f1e7b24",'
            b'"code":"482913"}'
        ),
        "retryVerification": b"",
        "requestHandoff": b"{}",
    }
)

#: Page-query inputs the client must refuse before any dispatch.
INVALID_QUERY_INPUTS: Final[tuple[Mapping[str, object], ...]] = (
    MappingProxyType({"cursor": ""}),
    MappingProxyType({"cursor": None}),
    MappingProxyType({"cursor": 5}),
    MappingProxyType({"cursor": True}),
    MappingProxyType({"cursor": "\ud800"}),
    MappingProxyType({"cursor": "\udfff"}),
    MappingProxyType({"cursor": "a\ud800b"}),
    MappingProxyType({"limit": 0}),
    MappingProxyType({"limit": 101}),
    MappingProxyType({"limit": True}),
    MappingProxyType({"limit": 1.5}),
    MappingProxyType({"limit": "25"}),
    MappingProxyType({"limit": None}),
    MappingProxyType({"limit": 7, "cursor": "\ud83d"}),
)


# --------------------------------------------------------------------------- #
# Small helpers
# --------------------------------------------------------------------------- #


def _git_blob_sha1(payload: bytes) -> str:
    """Return the Git blob identity of one byte string."""

    return hashlib.sha1(b"blob %d\0" % len(payload) + payload).hexdigest()


def _record_hash(payload: bytes) -> str:
    """Return the RECORD-style digest of one byte string."""

    digest = hashlib.sha256(payload).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def _run(coroutine: Coroutine[Any, Any, T]) -> T:
    """Run one coroutine on a fresh event loop with stdlib asyncio only."""

    return asyncio.run(coroutine)


class _Recorder:
    """A scripted ``httpx.MockTransport`` that records requests at entry.

    Each step answers one request; the last step repeats. A recorder with no
    steps fails loudly if anything is sent, which is what the local-validation
    cases need.
    """

    def __init__(self, *steps: Callable[[httpx.Request, int], httpx.Response]) -> None:
        self.requests: list[httpx.Request] = []
        self._steps = steps
        self.transport = httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        index = len(self.requests)
        self.requests.append(request)
        if not self._steps:
            raise AssertionError("the transport must not be called")
        step = self._steps[min(index, len(self._steps) - 1)]
        return step(request, index)

    @property
    def count(self) -> int:
        return len(self.requests)

    @property
    def only(self) -> httpx.Request:
        assert self.count == 1, self.count
        return self.requests[0]


def _fixed(response: httpx.Response) -> Callable[[httpx.Request, int], httpx.Response]:
    """One step that always answers with the same response object."""

    return lambda request, index: response


def _make_client(recorded: _Recorder) -> ConversationsClient:
    """Build an entered-ready client that sends through ``recorded``."""

    return ConversationsClient(
        base_url=BASE_URL,
        token=TOKEN,
        subject=SUBJECT,
        _transport=recorded.transport,
    )


def _json_response(
    status: int, body: object, headers: Mapping[str, str] | None = None
) -> httpx.Response:
    """One JSON answer carrying a valid request ID header."""

    merged = {"content-type": "application/json", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(
        status, content=json.dumps(body).encode("utf-8"), headers=merged
    )


def _raw_response(
    status: int, body: bytes, headers: Mapping[str, str] | None = None
) -> httpx.Response:
    """One non-JSON answer, still carrying a valid request ID header."""

    merged = {"content-type": "text/plain", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(status, content=body, headers=merged)


def _error_response(
    status: int,
    code: str,
    *,
    request_id: str = REQUEST_ID,
    header_request_id: str | None = None,
    headers: Mapping[str, str] | None = None,
) -> httpx.Response:
    """The exact closed failure envelope, with the matching request ID header."""

    merged = {
        "x-request-id": request_id if header_request_id is None else header_request_id
    }
    if headers is not None:
        merged.update(headers)
    return _json_response(
        status,
        {"error": {"code": code, "requestId": request_id}},
        merged,
    )


def _expected_sdk_headers(operation: str) -> dict[str, str]:
    """The header values the SDK contributes to one prepared request."""

    headers = {
        "accept": "application/json",
        "authorization": f"Bearer {TOKEN}",
        "x-teekirol-subject": SUBJECT,
    }
    if ROUTES[operation].request_media == "application/json":
        headers["content-type"] = "application/json"
    if operation == "startConversation":
        headers["idempotency-key"] = START_KEY
    return headers


def _assert_sdk_headers(request: httpx.Request, operation: str) -> None:
    """Require exactly one of each contributed header, and nothing beside them."""

    expected = _expected_sdk_headers(operation)
    for name in SDK_HEADER_NAMES:
        values = request.headers.get_list(name)
        assert values == ([expected[name]] if name in expected else []), (operation, name)
    assert request.headers.get_list("cookie") == [], operation
    assert request.headers.get_list("forwarded") == [], operation
    assert request.headers.get_list("proxy-authorization") == [], operation


async def _invoke(client: ConversationsClient, operation: str) -> object:
    """Await one published operation on an entered client."""

    if operation == "startConversation":
        return await client.start_conversation(idempotency_key=START_KEY)
    if operation == "sendMessage":
        return await client.send_message(
            conversation_id=CONVERSATION_ID,
            client_message_id=CLIENT_MESSAGE_ID,
            text=TEXT,
        )
    if operation == "retryMessage":
        return await client.retry_message(
            conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
        )
    if operation == "getConversation":
        return await client.get_conversation(conversation_id=CONVERSATION_ID)
    if operation == "listMessages":
        return await client.list_messages(conversation_id=CONVERSATION_ID)
    if operation == "submitVerification":
        return await client.submit_verification(
            conversation_id=CONVERSATION_ID,
            challenge_id=CHALLENGE_ID,
            submission_id=SUBMISSION_ID,
            code=PROOF_CODE,
        )
    if operation == "retryVerification":
        return await client.retry_verification(
            conversation_id=CONVERSATION_ID,
            challenge_id=CHALLENGE_ID,
            submission_id=SUBMISSION_ID,
        )
    if operation == "requestHandoff":
        return await client.request_handoff(conversation_id=CONVERSATION_ID)
    raise AssertionError(f"{operation} is not a published operation")


def _call(recorded: _Recorder, operation: str) -> object:
    """Run one public entry point with the fixed synthetic identifiers."""

    async def scenario() -> object:
        async with _make_client(recorded) as client:
            return await _invoke(client, operation)

    return _run(scenario())


def _success_body(operation: str) -> dict[str, Any]:
    """Build one success body from the artifact's own declared members."""

    if operation == "startConversation":
        return {"conversationId": CONVERSATION_ID, "createdAt": CREATED_AT}
    if operation in ("sendMessage", "retryMessage"):
        return {
            "conversationId": CONVERSATION_ID,
            "clientMessageId": CLIENT_MESSAGE_ID,
            "messageId": MESSAGE_ID,
            "acceptedAt": ACCEPTED_AT,
            "status": "accepted",
        }
    if operation == "getConversation":
        return {
            "conversationId": CONVERSATION_ID,
            "createdAt": CREATED_AT,
            "access": "verified",
            "verificationState": "verified",
            "challenge": None,
            "retrySubmissionId": None,
            "handoff": {"status": "requested"},
        }
    if operation == "listMessages":
        return {
            "messages": [
                {
                    "messageId": MESSAGE_ID_UPPER,
                    "role": "assistant",
                    "createdAt": ACCEPTED_AT,
                    "text": "",
                }
            ],
            "nextCursor": CURSOR,
        }
    if operation in ("submitVerification", "retryVerification"):
        return {"outcome": "verified"}
    if operation == "requestHandoff":
        return {"status": "requested"}
    raise AssertionError(f"{operation} is not a published operation")


def _success_record(operation: str) -> object:
    """The record the SDK must project from :func:`_success_body`."""

    if operation == "startConversation":
        return ConversationStart(conversation_id=CONVERSATION_ID, created_at=CREATED_AT)
    if operation in ("sendMessage", "retryMessage"):
        return MessageReceipt(
            conversation_id=CONVERSATION_ID,
            client_message_id=CLIENT_MESSAGE_ID,
            message_id=MESSAGE_ID,
            accepted_at=ACCEPTED_AT,
            status="accepted",
        )
    if operation == "getConversation":
        return ConversationState(
            conversation_id=CONVERSATION_ID,
            created_at=CREATED_AT,
            access="verified",
            verification_state="verified",
            challenge=None,
            retry_submission_id=None,
            handoff=ConversationHandoff(status="requested"),
        )
    if operation == "listMessages":
        return MessagePage(
            messages=(
                ConversationMessage(
                    message_id=MESSAGE_ID_UPPER,
                    role="assistant",
                    created_at=ACCEPTED_AT,
                    text="",
                ),
            ),
            next_cursor=CURSOR,
        )
    if operation in ("submitVerification", "retryVerification"):
        return VerificationResult(outcome="verified")
    if operation == "requestHandoff":
        return HandoffResult(status="requested")
    raise AssertionError(f"{operation} is not a published operation")


def _assert_declared_shape(value: object, schema_name: str) -> None:
    """Require one response value to carry exactly the artifact's required members."""

    schema = RESOLVER.schema(schema_name)
    assert isinstance(value, Mapping), schema_name
    assert set(value) == set(schema.get("required", ())), schema_name
    properties: Mapping[str, Any] = schema["properties"]
    for member, member_value in value.items():
        _assert_declared_member(member_value, properties[member])


def _assert_declared_member(value: object, declared: Mapping[str, Any]) -> None:
    """Require one member value to follow its declared schema node."""

    if "$ref" in declared:
        _assert_referenced_shape(value, _reference_name(declared["$ref"]))
        return
    branches = declared.get("anyOf")
    if branches:
        if value is None:
            assert any(branch.get("type") == "null" for branch in branches)
            return
        for branch in branches:
            if "$ref" in branch:
                _assert_referenced_shape(value, _reference_name(branch["$ref"]))
                return
        raise AssertionError("a nullable member has no object branch")
    if declared.get("type") == "array":
        assert isinstance(value, list)
        for entry in value:
            _assert_declared_member(entry, declared["items"])


def _assert_referenced_shape(value: object, schema_name: str) -> None:
    """Require an object-typed reference, or accept any scalar."""

    schema = RESOLVER.schema(schema_name)
    if schema.get("type") == "object":
        _assert_declared_shape(value, schema_name)
        return
    assert value is not None, schema_name


def _expected_response_headers(operation: str, status: int) -> tuple[str, ...]:
    """The response header names the contract declares for one status."""

    names = {"Cache-Control", "X-Request-Id"}
    if operation == "startConversation" and status == 201:
        names.add("Location")
    if status == 401:
        names.add("WWW-Authenticate")
    if status in (429, 503):
        names.add("Retry-After")
    return tuple(sorted(names))


def _first_route_for(code: str) -> tuple[str, int]:
    """Return one operation and status that declares ``code``."""

    for operation, route in ROUTES.items():
        for status in sorted(route.error_codes):
            if code in route.error_codes[status]:
                return operation, status
    raise AssertionError(f"no route declares the code {code!r}")


# --------------------------------------------------------------------------- #
# The frozen artifact and its identity
# --------------------------------------------------------------------------- #


def test_provisional_contract_frozen_input_identity() -> None:
    """The frozen input is the exact artifact the specification pins."""

    identity = ADAPTER.contract_identity()
    assert FROZEN_CONTRACT_PATH == REPOSITORY_ROOT / str(identity["path"])
    assert REPOSITORY_ROOT / FROZEN_CONTRACT_RELATIVE == FROZEN_CONTRACT_PATH
    assert len(FROZEN_CONTRACT_BYTES) == identity["bytes"] == 71_291
    assert (
        hashlib.sha256(FROZEN_CONTRACT_BYTES).hexdigest()
        == identity["sha256"]
        == "cb62e77d0b74fc9b9684b59386ef633bc9ba2e03308d537e002376ae9703040b"
    )
    assert (
        _git_blob_sha1(FROZEN_CONTRACT_BYTES)
        == identity["git_blob"]
        == "43c5aa1c45f108a6864777f9358818098933b15c"
    )
    assert CONTRACT["openapi"] == identity["openapi"] == "3.1.0"
    assert CONTRACT["info"]["version"] == identity["info_version"] == "0.1.0"
    assert (
        CONTRACT["x-teekirol-contract-status"]
        == identity["contract_status"]
        == "preview"
    )
    assert CONTRACT["x-teekirol-max-request-bytes"] == 65_536
    assert CONTRACT["security"] == [{"bearerAuth": []}]


def test_provisional_contract_installed_resource_matches_the_frozen_input() -> None:
    """The installed artifact resource is the frozen input, byte for byte."""

    installed = _contract.contract_bytes()
    assert installed == FROZEN_CONTRACT_BYTES
    assert _contract.contract_sha256() == hashlib.sha256(installed).hexdigest()
    resource = Path(str(_contract.contract_path())).resolve()
    assert resource.is_file()
    assert resource.is_relative_to(Path(sys.prefix).resolve())
    distribution = importlib.metadata.distribution("teekirol-conversations")
    assert distribution.metadata["Name"] == "teekirol-conversations"
    assert distribution.version == teekirol_conversations.__version__ == "0.1.0"
    record = {
        str(entry): ("" if entry.hash is None else entry.hash.value)
        for entry in (distribution.files or ())
    }
    artifact = "teekirol_conversations/openapi/v1.yaml"
    assert record[artifact] == _record_hash(installed)
    for member, digest in record.items():
        if not digest or "RECORD" in member:
            continue
        located = Path(str(distribution.locate_file(member)))
        assert located.is_file(), member
        assert _record_hash(located.read_bytes()) == digest, member
    inventory = hashlib.sha256(
        "\n".join(
            f"{member} {digest}" for member, digest in sorted(record.items())
        ).encode()
    ).hexdigest()
    report = {
        "group": GROUP,
        "contract_path": FROZEN_CONTRACT_RELATIVE,
        "contract_git_blob": _git_blob_sha1(installed),
        "contract_sha256": hashlib.sha256(installed).hexdigest(),
        "distribution": f"teekirol-conversations=={distribution.version}",
        "installed_file_inventory_digest": inventory,
    }
    assert report["contract_git_blob"] == "43c5aa1c45f108a6864777f9358818098933b15c"
    assert report["contract_sha256"] == (
        "cb62e77d0b74fc9b9684b59386ef633bc9ba2e03308d537e002376ae9703040b"
    )
    assert report["distribution"] == "teekirol-conversations==0.1.0"
    assert re.fullmatch(r"[0-9a-f]{64}", inventory) is not None


def test_provisional_contract_duplicate_keys_are_refused() -> None:
    """A repeated mapping key stops the load; the frozen artifact has none."""

    repeated_operation = (
        b"openapi: 3.1.0\n"
        b"paths:\n"
        b"  /v1/conversations:\n"
        b"    post:\n"
        b"      operationId: startConversation\n"
        b"      operationId: sendMessage\n"
    )
    with pytest.raises(yaml.constructor.ConstructorError):
        _load_contract(repeated_operation)
    repeated_member = (
        b"components:\n"
        b"  schemas:\n"
        b"    Cursor:\n"
        b"      type: string\n"
        b"      minLength: 1\n"
        b"      minLength: 2\n"
    )
    with pytest.raises(yaml.constructor.ConstructorError):
        _load_contract(repeated_member)
    assert _load_contract(FROZEN_CONTRACT_BYTES)["openapi"] == "3.1.0"
    assert len(CONTRACT["paths"]) == 7
    assert len(ROUTES) == 8


def test_provisional_contract_references_resolve_locally() -> None:
    """Every local reference of the frozen artifact resolves, and only locally."""

    references = list(RESOLVER.iter_references(CONTRACT))
    assert len(references) > 100
    assert all(reference.startswith("#/") for reference in references)
    for reference in references:
        assert RESOLVER.pointer(reference) is not None
    with pytest.raises(KeyError):
        RESOLVER.pointer("#/components/schemas/Absent")
    with pytest.raises(KeyError):
        RESOLVER.pointer("https://example.invalid/v1.yaml#/components/schemas/Cursor")
    subject = RESOLVER.pointer("#/components/parameters/SubjectHeader")
    assert (subject["name"], subject["in"], subject["required"]) == (
        "X-Teekirol-Subject",
        "header",
        True,
    )
    assert subject["schema"]["minLength"] == 16
    assert subject["schema"]["maxLength"] == 96
    assert subject["schema"]["pattern"] == "^[A-Za-z0-9_-]+$"
    key = RESOLVER.pointer("#/components/parameters/IdempotencyKeyHeader")
    assert (key["name"], key["in"], key["required"]) == (
        "Idempotency-Key",
        "header",
        True,
    )
    assert key["schema"] == {"$ref": "#/components/schemas/UuidV4"}


# --------------------------------------------------------------------------- #
# Operations, scopes, requests and responses
# --------------------------------------------------------------------------- #


def test_provisional_contract_publishes_the_eight_operations() -> None:
    """The artifact publishes exactly the eight approved operations."""

    assert set(ROUTES) == set(EXPECTED_OPERATIONS)
    assert len(ROUTES) == 8
    for operation, (method, template) in EXPECTED_OPERATIONS.items():
        route = ROUTES[operation]
        assert (route.method, route.template) == (method, template), operation
        assert CONTRACT["paths"][template][method]["operationId"] == operation
    assert len({(route.method, route.template) for route in ROUTES.values()}) == 8
    assert tuple(get_args(ConversationOperationId)) == tuple(EXPECTED_OPERATIONS)


def test_provisional_contract_declares_scopes_and_request_media() -> None:
    """Scopes carry the literal prefix; request media is JSON or zero bytes."""

    for operation, scopes in EXPECTED_SCOPES.items():
        route = ROUTES[operation]
        assert route.scopes == scopes, operation
        assert all(scope.startswith("conversations:") for scope in route.scopes)
    assert sorted({scope for route in ROUTES.values() for scope in route.scopes}) == [
        "conversations:read",
        "conversations:send",
        "conversations:start",
        "conversations:verify",
    ]
    for operation, media in EXPECTED_REQUEST_MEDIA.items():
        assert ROUTES[operation].request_media == media, operation
    assert {route.request_media for route in ROUTES.values()} == {
        "application/json",
        "zero-bytes",
    }


def test_provisional_contract_declares_parameters() -> None:
    """Each operation declares exactly its resolved parameter names."""

    for operation, parameters in EXPECTED_PARAMETERS.items():
        assert ROUTES[operation].parameters == parameters, operation
        assert "X-Teekirol-Subject" in parameters
    assert [
        operation
        for operation in ROUTES
        if "Idempotency-Key" in ROUTES[operation].parameters
    ] == ["startConversation"]
    assert [
        operation for operation in ROUTES if "limit" in ROUTES[operation].parameters
    ] == ["listMessages"]
    assert ROUTES["listMessages"].parameters[-2:] == ("limit", "cursor")
    query = RESOLVER.pointer("#/components/parameters/LimitQuery")
    assert (query["name"], query["in"], query["required"]) == (
        "limit",
        "query",
        False,
    )
    assert query["schema"] == {
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 50,
    }
    cursor = RESOLVER.pointer("#/components/parameters/CursorQuery")
    assert (cursor["name"], cursor["in"], cursor["required"]) == (
        "cursor",
        "query",
        False,
    )
    assert cursor["schema"] == {"$ref": "#/components/schemas/Cursor"}


def test_provisional_contract_declares_closed_request_shapes() -> None:
    """A JSON route declares one closed request object; a bodyless route none."""

    for operation, expected in EXPECTED_REQUEST_SCHEMAS.items():
        route = ROUTES[operation]
        declared = CONTRACT["paths"][route.template][route.method]
        if expected is None:
            assert "requestBody" not in declared, operation
            continue
        schema_name, required = expected
        assert "requestBody" in declared, operation
        body = declared["requestBody"]
        assert body["required"] is True, operation
        assert tuple(body["content"]) == ("application/json",), operation
        reference = body["content"]["application/json"]["schema"]["$ref"]
        assert _reference_name(reference) == schema_name, operation
        schema = RESOLVER.schema(schema_name)
        assert schema["type"] == "object", operation
        assert schema["additionalProperties"] is False, operation
        assert tuple(schema.get("required", ())) == required, operation
        assert set(schema["properties"]) == set(required), operation
    empty = RESOLVER.schema("EmptyObjectRequest")
    assert empty["maxProperties"] == 0
    assert empty["properties"] == {}
    send = RESOLVER.schema("SendMessageRequest")
    assert send["properties"]["text"]["maxLength"] == 8000
    assert send["properties"]["text"]["x-teekirol-max-utf16-code-units"] == 8000
    assert send["properties"]["clientMessageId"] == {
        "$ref": "#/components/schemas/UuidV4"
    }
    verification = RESOLVER.schema("VerificationRequest")
    assert verification["properties"]["code"]["maxLength"] == 200
    assert verification["properties"]["code"]["x-teekirol-max-utf16-code-units"] == 200
    assert verification["properties"]["challengeId"] == {
        "$ref": "#/components/schemas/UuidV4"
    }
    assert verification["properties"]["submissionId"] == {
        "$ref": "#/components/schemas/UuidV4"
    }


def test_provisional_contract_declares_response_members_and_statuses() -> None:
    """Every success body and every declared status is what the plan states."""

    for operation, (status, schema_name) in EXPECTED_SUCCESS.items():
        route = ROUTES[operation]
        assert (route.success_status, route.success_schema) == (status, schema_name)
        assert set(route.error_codes) == set(EXPECTED_ROUTE_STATUSES[operation])
        assert dict(route.error_codes) == dict(EXPECTED_ROUTE_STATUSES[operation])
        assert sum(1 for codes in route.error_codes.values() if not codes) == 1
        assert route.error_codes[status] == ()
    for schema_name, members in EXPECTED_RESPONSE_MEMBERS.items():
        schema = RESOLVER.schema(schema_name)
        assert schema["type"] == "object", schema_name
        assert tuple(schema.get("required", ())) == members, schema_name
        assert set(schema["properties"]) == set(members), schema_name


def test_provisional_contract_declares_response_headers() -> None:
    """Header names follow the contract's one documented rule per status."""

    for operation, route in ROUTES.items():
        for status, headers in route.response_headers.items():
            assert headers == _expected_response_headers(operation, status), (
                operation,
                status,
            )
    assert ROUTES["startConversation"].success_headers == (
        "Cache-Control",
        "Location",
        "X-Request-Id",
    )
    assert ROUTES["listMessages"].success_headers == (
        "Cache-Control",
        "X-Request-Id",
    )
    cache_control = RESOLVER.pointer("#/components/headers/CacheControl")
    assert cache_control["required"] is True
    request_id = RESOLVER.pointer("#/components/headers/XRequestId")
    assert request_id["schema"] == {"$ref": "#/components/schemas/UuidServer"}
    location = RESOLVER.pointer("#/components/headers/Location")
    assert location["schema"]["pattern"] == (
        "^/v1/conversations/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}"
        "-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
    )
    retry_after = RESOLVER.pointer("#/components/headers/RetryAfter")
    assert retry_after["schema"] == {"type": "integer", "minimum": 0}
    challenge = RESOLVER.pointer("#/components/headers/WWWAuthenticate")
    assert challenge["schema"]["pattern"] == "^Bearer"


def test_provisional_contract_declares_the_closed_code_map() -> None:
    """The published code/status map is closed, route-consistent and SDK-known."""

    declared = CONTRACT["x-teekirol-error-code-status"]
    assert dict(declared) == dict(EXPECTED_CODE_STATUS)
    assert len(declared) == 17
    assert set(declared) == set(get_args(WireErrorCode))
    assert dict(sdk_errors.WIRE_STATUS) == dict(EXPECTED_CODE_STATUS)
    assert sdk_errors.RETRY_BEARING_CODES == frozenset(
        {"rate_limited", "temporarily_unavailable"}
    )
    for operation, route in ROUTES.items():
        for status, codes in route.error_codes.items():
            for code in codes:
                assert EXPECTED_CODE_STATUS[code] == status, (operation, status, code)
    for code, status in EXPECTED_CODE_STATUS.items():
        operation, declared_status = _first_route_for(code)
        assert declared_status == status, code
        assert code in ROUTES[operation].error_codes[status], code
    error_body = RESOLVER.schema("ErrorBody")
    assert tuple(error_body["required"]) == ("code", "requestId")
    assert error_body["additionalProperties"] is False
    envelope = RESOLVER.schema("ErrorEnvelope")
    assert envelope["additionalProperties"] is False
    assert tuple(envelope["required"]) == ("error",)
    assert error_body["properties"]["code"] == {"$ref": "#/components/schemas/ErrorCode"}
    assert error_body["properties"]["requestId"] == {
        "$ref": "#/components/schemas/UuidServer"
    }
    assert set(RESOLVER.schema("ErrorCode")["enum"]) == set(EXPECTED_CODE_STATUS)


def test_provisional_contract_declares_enums_the_records_close_over() -> None:
    """Each closed enum is exactly the SDK's closed Literal alias."""

    for schema_name, (members, alias) in EXPECTED_ENUMS.items():
        assert tuple(RESOLVER.schema(schema_name)["enum"]) == members, schema_name
        assert tuple(get_args(alias)) == members, schema_name
    receipt = RESOLVER.schema("Receipt")
    status = {
        key: value
        for key, value in receipt["properties"]["status"].items()
        if key != "description"
    }
    assert status == {"type": "string", "const": "accepted"}
    assert tuple(get_args(ReceiptStatus)) == ("accepted",)
    assert tuple(get_args(MessageRole)) == ("customer", "assistant", "adviser")


def test_provisional_contract_declares_identifier_grammars() -> None:
    """The identifier, cursor and timestamp grammars are the documented ones."""

    uuid_v4 = RESOLVER.schema("UuidV4")
    assert uuid_v4["pattern"] == (
        "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
    )
    uuid_server = RESOLVER.schema("UuidServer")
    assert uuid_server["pattern"] == (
        "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}"
        "-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )
    timestamp = RESOLVER.schema("Timestamp")
    assert timestamp["pattern"] == "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$"
    caller_shape = re.compile(uuid_v4["pattern"])
    server_shape = re.compile(uuid_server["pattern"])
    stamp_shape = re.compile(timestamp["pattern"])
    for identifier in (
        VECTOR_CONVERSATION_ID,
        CONVERSATION_ID,
        START_KEY,
        CLIENT_MESSAGE_ID,
        CHALLENGE_ID,
        SUBMISSION_ID,
    ):
        assert caller_shape.fullmatch(identifier), identifier
        assert server_shape.fullmatch(identifier), identifier
    for identifier in (MESSAGE_ID, MESSAGE_ID_UPPER, REQUEST_ID, OTHER_REQUEST_ID):
        assert server_shape.fullmatch(identifier), identifier
    assert not caller_shape.fullmatch(CONVERSATION_ID.upper())
    assert not caller_shape.fullmatch("8f14e45f-ceea-3e3d-a0f2-6b1f2f0a9c31")
    assert not caller_shape.fullmatch("8f14e45f-ceea-4e3d-c0f2-6b1f2f0a9c31")
    assert not caller_shape.fullmatch(CONVERSATION_ID.replace("-", ""))
    assert server_shape.fullmatch(MESSAGE_ID_UPPER)
    assert not server_shape.fullmatch(MESSAGE_ID.replace("-", ""))
    for stamp in (CREATED_AT, ACCEPTED_AT, EXPIRES_AT):
        assert stamp_shape.fullmatch(stamp), stamp
    assert not stamp_shape.fullmatch("2025-01-15T09:30:00.00Z")
    assert not stamp_shape.fullmatch("2025-01-15T09:30:00.000+00:00")
    assert not stamp_shape.fullmatch("2025-01-15 09:30:00.000Z")


# --------------------------------------------------------------------------- #
# The shared cursor decision and its frozen baseline facts
# --------------------------------------------------------------------------- #


def test_provisional_contract_records_the_frozen_next_cursor_branch() -> None:
    """The frozen response union permits an empty string; the client refuses it.

    This is the recorded discrepancy of the provisional pin: ``nextCursor`` is a
    bare ``type: [string, null]`` union with no ``minLength``, while the optional
    request ``Cursor`` is a nonempty scalar string. The Python client applies the
    shared cursor decision to both directions, so the frozen schema and the
    client disagree here and no parity claim is made for this pin.
    """

    page = RESOLVER.schema("MessagePage")
    assert tuple(page["required"]) == ("messages", "nextCursor")
    branch = {
        key: value
        for key, value in page["properties"]["nextCursor"].items()
        if key != "description"
    }
    assert branch == {"type": ["string", "null"]}
    assert "minLength" not in page["properties"]["nextCursor"]
    assert page["properties"]["messages"]["items"] == {
        "$ref": "#/components/schemas/Message"
    }
    frozen_branch = page["properties"]["nextCursor"]["type"]
    assert frozen_branch == ["string", "null"]
    assert "string" in frozen_branch
    assert isinstance("", str)
    cursor = RESOLVER.schema("Cursor")
    assert cursor["type"] == "string"
    assert cursor["minLength"] == 1
    assert "maxLength" not in cursor
    assert "pattern" not in cursor
    assert cursor["examples"] == ["v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU"]
    recorded = {record["subject"]: record for record in ADAPTER.baseline_differences()}
    assert set(recorded) == {
        "space_in_query_component",
        "isolated_surrogate_in_query_component",
        "next_cursor_empty_string",
    }
    assert recorded["space_in_query_component"]["frozen_sdk_expectation"] == "%20"
    assert recorded["space_in_query_component"]["node_urlsearchparams"] == "+"
    assert (
        recorded["isolated_surrogate_in_query_component"]["node_urlsearchparams"]
        == "\ufffd"
    )
    assert recorded["next_cursor_empty_string"]["node_response_parser"] == "rejects"
    assert recorded["next_cursor_empty_string"][
        "python_client_expectation"
    ].startswith("rejects")
    assert "no minLength" in recorded["next_cursor_empty_string"]["frozen_schema"]
    assert recorded["next_cursor_empty_string"]["frozen_schema"].startswith(
        "type: [string, null]"
    )


def test_provisional_contract_reference_decoding_matches_fixed_values() -> None:
    """The four targets and the component observations are the fixed facts."""

    assert ADAPTER.reference_decode_pairs() == (
        ("+", "+"),
        ("%2B", "+"),
        ("%20", " "),
        ("%252B", "%2B"),
        ("%C3%A9%F0%9F%98%80", "\u00e9\U0001F600"),
    )
    assert ADAPTER.reference_decode_rejections() == ("%G1", "%C3")
    for malformed in ("%", "%2", "%GG", "%C3%28"):
        with pytest.raises(ADAPTER.QueryDecodeError):
            ADAPTER.decode_query_component(malformed)
    assert ADAPTER.decode_query_component("+") == "+"
    # One extra fixed reference case for the reference reading only: a lowercase
    # escape is read exactly like its uppercase spelling, while the four prepared
    # targets above keep their uppercase wire form.
    assert ADAPTER.decode_query_component("%2b") == "+"
    assert [target.case for target in PREPARED_TARGETS] == [
        "no_query",
        "limit_one",
        "limit_seven_and_cursor",
        "cursor_only",
    ]
    for target in PREPARED_TARGETS:
        assert target.target == ADAPTER.conversation_message_path() + target.suffix
        assert set(target.decoded) <= {"limit", "cursor"}
        assert target.target.isascii()
        path, decoded = ADAPTER.parse_target(target.target)
        assert path == ADAPTER.conversation_message_path()
        assert dict(decoded) == dict(target.decoded)
    mixed = PREPARED_TARGETS[2]
    assert mixed.suffix == "?limit=7&cursor=A%20%2B%252B%2F%C3%A9"
    assert "%20" in mixed.suffix
    assert "%2B" in mixed.suffix
    assert "%252B" in mixed.suffix
    assert "+" not in mixed.suffix
    assert mixed.suffix.count("?") == 1
    assert mixed.decoded["cursor"] == "A +%2B/\u00e9"
    scalars = PREPARED_TARGETS[3]
    assert scalars.suffix == "?cursor=azAZ09-._~%2A%F0%9F%98%80%EF%BF%BD"
    assert scalars.decoded["cursor"].endswith("\U0001F600\ufffd")
    assert scalars.decoded["cursor"][:-2] == "azAZ09-._~*"
    with pytest.raises(ADAPTER.VectorError):
        ADAPTER.parse_target(f"{ADAPTER.conversation_message_path()}?limit=1&limit=1")
    with pytest.raises(ADAPTER.VectorError):
        ADAPTER.parse_target(f"{ADAPTER.conversation_message_path()}?limit=1&size=2")


@pytest.mark.parametrize(
    "fixed_target", PREPARED_TARGETS, ids=[case.case for case in PREPARED_TARGETS]
)
def test_provisional_contract_prepared_targets_match_fixed_bytes(
    fixed_target: Any,
) -> None:
    """Each supplied page query prepares exactly the fixed complete target."""

    empty_page: dict[str, object] = {"messages": [], "nextCursor": None}
    recorded = _Recorder(_fixed(_json_response(200, empty_page)))

    async def scenario() -> MessagePage:
        options: dict[str, Any] = {"conversation_id": VECTOR_CONVERSATION_ID}
        if fixed_target.limit is not None:
            options["limit"] = fixed_target.limit
        if fixed_target.cursor is not None:
            options["cursor"] = fixed_target.cursor
        async with _make_client(recorded) as client:
            return await client.list_messages(**options)

    page = _run(scenario())
    assert page == MessagePage(messages=(), next_cursor=None)
    assert recorded.count == 1
    request = recorded.only
    assert request.method == "GET"
    assert request.content == b""
    prepared = request.url.raw_path
    assert prepared == fixed_target.target.encode("ascii"), prepared
    _assert_sdk_headers(request, "listMessages")
    path, decoded = ADAPTER.parse_target(prepared.decode("ascii"))
    assert path == ADAPTER.conversation_message_path()
    assert dict(decoded) == dict(fixed_target.decoded)
    assert ADAPTER.parse_target(fixed_target.target)[1] == fixed_target.decoded
    if fixed_target.suffix:
        assert prepared.decode("ascii").endswith(fixed_target.suffix)
    else:
        assert b"?" not in prepared


def test_provisional_contract_refuses_invalid_page_queries() -> None:
    """An empty, null, non-string or surrogate cursor never reaches dispatch."""

    for options in INVALID_QUERY_INPUTS:
        recorded = _Recorder()

        async def scenario() -> MessagePage:
            async with _make_client(recorded) as client:
                # The wrong-typed values are the case: the client, not the type
                # checker, is what must refuse them before any dispatch.
                return await client.list_messages(
                    conversation_id=CONVERSATION_ID,
                    **options,  # type: ignore[arg-type]
                )

        with pytest.raises(ConversationsInputError) as raised:
            _run(scenario())
        failure = raised.value
        assert recorded.count == 0, options
        assert failure.code == "invalid_input", options
        assert failure.status == 0, options
        assert failure.operation == "listMessages", options
        assert failure.request_id is None, options
        assert failure.retry_after_seconds is None, options
        assert failure.commit_unknown is False, options
        assert failure.__cause__ is None, options
        assert failure.__context__ is None, options


# --------------------------------------------------------------------------- #
# Projections and refusals through ordinary mock transports
# --------------------------------------------------------------------------- #


def test_provisional_contract_projects_each_declared_success_shape() -> None:
    """Every declared success body projects to its frozen record, once only."""

    for operation, (status, schema_name) in EXPECTED_SUCCESS.items():
        body = _success_body(operation)
        _assert_declared_shape(body, schema_name)
        recorded = _Recorder(_fixed(_json_response(status, body)))
        projected = _call(recorded, operation)
        assert projected == _success_record(operation), operation
        assert recorded.count == 1, operation
        request = recorded.only
        assert request.method == ROUTES[operation].method.upper(), operation
        assert request.url.raw_path == EXPECTED_TARGETS[operation], operation
        assert request.content == EXPECTED_ENTITIES[operation], operation
        _assert_sdk_headers(request, operation)


def test_provisional_contract_ignores_additive_response_members() -> None:
    """Compatible optional additions are read past, at every level."""

    body = _success_body("listMessages")
    _assert_declared_shape(body, "MessagePage")
    extended: dict[str, Any] = dict(body)
    extended["serverNote"] = "additive"
    extended["messages"] = [
        dict(entry, receiptState="additive") for entry in body["messages"]
    ]
    extended["messages"][0]["tags"] = ["additive"]
    recorded = _Recorder(_fixed(_json_response(200, extended)))
    projected = _call(recorded, "listMessages")
    assert projected == _success_record("listMessages")
    assert projected == MessagePage(
        messages=(
            ConversationMessage(
                message_id=MESSAGE_ID_UPPER,
                role="assistant",
                created_at=ACCEPTED_AT,
                text="",
            ),
        ),
        next_cursor=CURSOR,
    )
    state = _success_body("getConversation")
    extended_state = dict(state, access="verified", serverNote="additive")
    extended_state["handoff"] = {"status": "requested", "updatedAt": ACCEPTED_AT}
    recorded_state = _Recorder(_fixed(_json_response(200, extended_state)))
    projected_state = _call(recorded_state, "getConversation")
    assert projected_state == _success_record("getConversation")


def test_provisional_contract_refuses_the_forms_the_frozen_schema_allows() -> None:
    """An empty or malformed nextCursor is refused although the schema allows it."""

    invalid_pages: tuple[object, ...] = (
        {"messages": [], "nextCursor": ""},
        {"messages": []},
        {"messages": [], "nextCursor": 5},
        {"messages": [], "nextCursor": []},
        {"messages": [], "nextCursor": {}},
        {"messages": [], "nextCursor": "\ud800"},
        {"messages": [], "nextCursor": "\udfff"},
        {"nextCursor": None},
        {"messages": "not-an-array", "nextCursor": None},
        [{"messages": [], "nextCursor": None}],
    )
    for body in invalid_pages:
        recorded = _Recorder(_fixed(_json_response(200, body)))
        with pytest.raises(ConversationsResponseError) as raised:
            _call(recorded, "listMessages")
        failure = raised.value
        assert failure.code == "invalid_response", body
        assert failure.status == 200, body
        assert failure.operation == "listMessages", body
        assert failure.request_id == REQUEST_ID, body
        assert failure.retry_after_seconds is None, body
        assert failure.commit_unknown is False, body
        assert recorded.count == 1, body
    survivor = _Recorder(
        _fixed(_json_response(200, {"messages": [], "nextCursor": CURSOR}))
    )
    assert _call(survivor, "listMessages") == MessagePage(
        messages=(), next_cursor=CURSOR
    )
    null_survivor = _Recorder(
        _fixed(_json_response(200, {"messages": [], "nextCursor": None}))
    )
    assert _call(null_survivor, "listMessages") == MessagePage(
        messages=(), next_cursor=None
    )


def test_provisional_contract_refuses_each_published_code_status_pair() -> None:
    """Each published verdict is trusted on a route that declares it."""

    for code, status in EXPECTED_CODE_STATUS.items():
        operation, declared_status = _first_route_for(code)
        assert declared_status == status, code
        recorded = _Recorder(_fixed(_error_response(status, code)))
        with pytest.raises(ConversationsError) as raised:
            _call(recorded, operation)
        failure = raised.value
        assert type(failure) is ConversationsError, code
        assert failure.code == code, code
        assert failure.status == status, code
        assert failure.operation == operation, code
        assert failure.request_id == REQUEST_ID, code
        assert failure.retry_after_seconds is None, code
        assert failure.commit_unknown is (
            operation == "startConversation" and code == "temporarily_unavailable"
        ), code
        assert recorded.count == 1, code
        assert CLIENT_MESSAGE_ID not in str(failure)
        assert TEXT not in str(failure)


def test_provisional_contract_keeps_reads_and_writes_distinct_on_refusal() -> None:
    """Only an ambiguous POST verdict may leave the write unknown."""

    cases = (
        ("startConversation", 503, "temporarily_unavailable", True),
        ("sendMessage", 503, "temporarily_unavailable", True),
        ("sendMessage", 429, "rate_limited", False),
        ("sendMessage", 409, "turn_pending", False),
        ("sendMessage", 422, "content_refused", False),
        ("getConversation", 503, "temporarily_unavailable", False),
        ("listMessages", 429, "rate_limited", False),
        ("requestHandoff", 409, "handoff_closed", False),
    )
    for operation, status, code, commit_unknown in cases:
        recorded = _Recorder(_fixed(_error_response(status, code)))
        with pytest.raises(ConversationsError) as raised:
            _call(recorded, operation)
        failure = raised.value
        assert (failure.code, failure.status) == (code, status)
        assert failure.operation == operation
        assert failure.commit_unknown is commit_unknown, (operation, code)
        assert recorded.count == 1


def test_provisional_contract_bounds_the_retry_delay() -> None:
    """Only a single ASCII decimal Retry-After within the bound counts."""

    for header, expected in (
        ("0", 0),
        ("17", 17),
        ("9007199254740991", 9007199254740991),
        ("9007199254740992", None),
        ("-1", None),
        ("+7", None),
        ("1.5", None),
        (" 17 ", None),
        ("", None),
        ("Wed, 21 Oct 2015 07:28:00 GMT", None),
        ("abc", None),
    ):
        recorded = _Recorder(
            _fixed(_error_response(429, "rate_limited", headers={"retry-after": header}))
        )
        with pytest.raises(ConversationsError) as raised:
            _call(recorded, "listMessages")
        failure = raised.value
        assert failure.code == "rate_limited", header
        assert failure.status == 429, header
        assert failure.request_id == REQUEST_ID, header
        assert failure.retry_after_seconds == expected, header
        assert failure.commit_unknown is False, header


def test_provisional_contract_refuses_untrusted_answers() -> None:
    """An answer outside the published contract keeps no verdict and no delay."""

    missing_request_id = httpx.Response(
        409,
        content=json.dumps(
            {"error": {"code": "turn_pending", "requestId": REQUEST_ID}}
        ).encode("utf-8"),
        headers={"content-type": "application/json"},
    )
    untrusted = (
        (
            "mismatched request ID",
            _error_response(409, "turn_pending", header_request_id=OTHER_REQUEST_ID),
        ),
        ("code and status disagree", _error_response(409, "invalid_request")),
        ("unknown code", _error_response(400, "not_a_published_code")),
        ("missing request ID header", missing_request_id),
        (
            "non-object envelope",
            _json_response(
                409,
                [{"error": {"code": "turn_pending", "requestId": REQUEST_ID}}],
            ),
        ),
        (
            "extra envelope member",
            _json_response(
                409,
                {
                    "error": {
                        "code": "turn_pending",
                        "requestId": REQUEST_ID,
                        "detail": "additive",
                    }
                },
            ),
        ),
        ("malformed envelope body", _raw_response(409, b"not json")),
    )
    for label, response in untrusted:
        recorded = _Recorder(_fixed(response))
        with pytest.raises(ConversationsError) as raised:
            _call(recorded, "listMessages")
        failure = raised.value
        assert type(failure) is ConversationsResponseError, label
        assert failure.code == "invalid_response", label
        assert failure.request_id is None, label
        assert failure.retry_after_seconds is None, label
        assert failure.commit_unknown is False, label
        assert failure.operation == "listMessages", label
        assert recorded.count == 1
    wrong_success = (
        ("wrong 2xx", _json_response(201, _success_body("listMessages"))),
        ("broken JSON", _raw_response(200, b"not json")),
        ("non-object success", _json_response(200, [])),
        ("wrong status", _json_response(202, _success_body("listMessages"))),
    )
    for label, response in wrong_success:
        recorded = _Recorder(_fixed(response))
        with pytest.raises(ConversationsError) as raised:
            _call(recorded, "listMessages")
        failure = raised.value
        assert type(failure) is ConversationsResponseError, label
        assert failure.code == "invalid_response", label
        assert failure.request_id == REQUEST_ID, label
        assert failure.commit_unknown is False, label
    unknown_write = _Recorder(_fixed(_json_response(200, _success_body("sendMessage"))))
    with pytest.raises(ConversationsError) as raised_write:
        _call(unknown_write, "sendMessage")
    assert type(raised_write.value) is ConversationsResponseError
    assert raised_write.value.code == "invalid_response"
    assert raised_write.value.status == 200
    assert raised_write.value.commit_unknown is True
    assert raised_write.value.request_id == REQUEST_ID


def test_provisional_contract_records_match_the_declared_members() -> None:
    """Each frozen record's attributes are the artifact's members in snake_case."""

    records: Mapping[str, Any] = {
        "ConversationStart": ConversationStart,
        "Receipt": MessageReceipt,
        "ConversationState": ConversationState,
        "Challenge": Challenge,
        "MessagePage": MessagePage,
        "Message": ConversationMessage,
        "VerificationResult": VerificationResult,
        "Handoff": HandoffResult,
    }
    assert set(records) == set(EXPECTED_RESPONSE_MEMBERS)

    def snake(member: str) -> str:
        return re.sub(r"(?<!^)(?=[A-Z])", "_", member).lower()

    for schema_name, record in records.items():
        expected = tuple(
            snake(member) for member in EXPECTED_RESPONSE_MEMBERS[schema_name]
        )
        observed = tuple(field.name for field in fields(record))
        assert observed == expected, schema_name
    assert snake("retrySubmissionId") == "retry_submission_id"
    assert snake("nextCursor") == "next_cursor"
    assert tuple(field.name for field in fields(ConversationHandoff)) == ("status",)
    assert HandoffResult(status="requested") == HandoffResult(status="requested")
    with pytest.raises(AttributeError):
        MessagePage(messages=(), next_cursor=None).messages = ()  # type: ignore[misc]
