"""The phase 6 accepted-contract group for the installed Conversations Python SDK.

Selected on its own::

    "$SDK_PY" -I -m pytest \\
        "$REPO/packages/conversations-python/tests/test_accepted_contract.py" \\
        -k test_accepted_contract

Every case starts with ``test_accepted_contract``, so that filter selects the
whole group, including its parametrized cases, and nothing else. This group is
separate from ``test_provisional_contract`` on purpose: the frozen phase 3
baseline keeps its own pin and its own assertions, and this group is the one
that speaks about the accepted revision of this API pair.

What it establishes, and against what:

* the accepted pin in ``tests/acceptance/conversations-python/accepted-contract.json``
  is the reviewed revision, and the artifact in the checkout and the artifact
  inside the installed distribution are both byte-identical to it: exact Git
  blob, SHA-256 and byte length, with the superseded frozen pin retained as
  provenance;
* an independent oracle, in ``accepted_contract_support.py``, loads that
  artifact with a safe loader that refuses repeated keys after scalar keys are
  canonicalized (a numeric and a quoted status key collide), resolves local
  references only, and derives every published operation, its verb, path
  template, scopes, request media or zero-body rule, parameters, success
  status and schema, required response headers and closed per-status failure
  codes;
* those derived facts equal the literal reviewed expectations written in this
  file, in both directions, so neither a missing nor an extra operation,
  status or code can pass;
* the oracle refuses any schema keyword it does not implement, and the keyword
  inventory under the accepted routes is the reviewed closed set;
* the nullable branches are matched exhaustively: a valid null, a valid typed
  value, a missing member and an invalid non-null value for ``Page.nextCursor``,
  ``State.challenge``, ``State.retrySubmissionId`` and ``State.handoff``, plus a
  ``null``-only branch that refuses every non-null value, an empty cursor and a
  non-scalar cursor;
* each synthetic wire answer is validated by the oracle — declared status,
  declared response headers, parsed body — before the installed SDK's
  projection of it is compared, and the SDK's own refusals are checked for the
  answers where the oracle refuses too.

What it deliberately does not do, and therefore cannot credit: it runs no Node
client, no compiled server decoder and no mounted fixture. In particular it
does not credit the known nullable-tolerant Node response walker, and the
compiled ``decodeQueryComponent``/page-parser observations belong to the
``contract`` group of ``tests/acceptance/conversations-python/run.mjs``.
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
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Coroutine, Final, Mapping, Sequence, TypeVar

import httpx
import pytest

import teekirol_conversations
from teekirol_conversations import (
    ConversationHandoff,
    ConversationMessage,
    ConversationStart,
    ConversationState,
    ConversationsClient,
    ConversationsError,
    HandoffResult,
    MessagePage,
    MessageReceipt,
    VerificationResult,
)
from teekirol_conversations import _contract

from accepted_contract_support import (
    ACCEPTANCE_RELATIVE,
    ANNOTATIONS,
    CONTRACT_RELATIVE,
    OracleError,
    Operation,
    SUPPORTED_SCHEMA_KEYWORDS,
    UniqueKeySafeLoader,
    Validator,
    assert_supported_keywords,
    load_contract,
    load_pin,
    parse_suffix,
    schema_keywords,
)

T = TypeVar("T")

#: The group every test in this module is named after, and its only filter.
GROUP: Final[str] = "test_accepted_contract"



# --------------------------------------------------------------------------- #
# Fixed synthetic values
# --------------------------------------------------------------------------- #

BASE_URL: Final[str] = "https://partner.example"
CONVERSATION_ID: Final[str] = "3f9c1b62-7d84-4e51-9a0c-2b6f8e4d7a15"
START_KEY: Final[str] = "0f7d3c21-9b64-4d58-8e2a-5c1f9b7a3d60"
CLIENT_MESSAGE_ID: Final[str] = "7b2e5d94-1c38-4a6f-9d07-3e8b1f4c2a56"
CHALLENGE_ID: Final[str] = "c4d1e8a7-2f93-4b60-a5c8-1d7e3f9b0a42"
SUBMISSION_ID: Final[str] = "9a6f2c58-4d17-4e93-b8a0-6c3d5f1e7b24"
MESSAGE_ID: Final[str] = "2e8b7f31-6a5c-4d02-9f4b-8e1a3c7d560f"
MESSAGE_ID_UPPER: Final[str] = MESSAGE_ID.upper()
REQUEST_ID: Final[str] = "6c1a9d47-3e58-4b02-8f7a-2d9e4b6c1f35"
CREATED_AT: Final[str] = "2025-03-04T11:22:33.104Z"
ACCEPTED_AT: Final[str] = "2025-03-04T11:22:41.782Z"
EXPIRES_AT: Final[str] = "2025-03-04T11:27:33.104Z"
CURSOR: Final[str] = "v1.Qm4t9Zx2Lr7Vb1Nc8H"
TEXT: Final[str] = "My card was declined twice this morning."
PROOF_CODE: Final[str] = "482913"
TOKEN: Final[str] = "tkc_d21c6b8f-4a53-4e07-9b1d-3f8a7c2e5d90." + "A" * 43
SUBJECT: Final[str] = "partner-alias_9f3c2a"

#: The response header values every accepted answer carries.
WIRE_HEADERS: Final[Mapping[str, str]] = {
    "cache-control": "no-store",
    "content-type": "application/json",
    "x-request-id": REQUEST_ID,
}

#: The accepted pin, quoted literally so a changed JSON record cannot move it.
ACCEPTED_GIT_BLOB: Final[str] = "7b731571fd1c132d8cfd2bc4639ce26032336828"
ACCEPTED_SHA256: Final[str] = (
    "bc0d195864cf0c4ef929af6754e7bd1f97dfe8d5b8b5d6c8f0a3868c14c10c9d"
)
ACCEPTED_BYTES: Final[int] = 72_938
ACCEPTED_API_BASE: Final[str] = "57c73be61f02a033714c0370b5470f132e0fd7d5"
ACCEPTED_REPLAY: Final[str] = "66999f26d0580fa43d329023bc4de53432abda12"

#: The superseded frozen pin, still recorded and still readable.
FROZEN_GIT_BLOB: Final[str] = "43c5aa1c45f108a6864777f9358818098933b15c"
FROZEN_SHA256: Final[str] = (
    "cb62e77d0b74fc9b9684b59386ef633bc9ba2e03308d537e002376ae9703040b"
)
FROZEN_BYTES: Final[int] = 71_291


@dataclass(frozen=True, slots=True)
class ReviewedOperation:
    """One operation as this file expects it, typed from the pinned revision."""

    method: str
    template: str
    scopes: tuple[str, ...]
    request_media: str | None
    request_schema: str | None
    query_parameters: tuple[str, ...]
    header_parameters: tuple[str, ...]
    path_parameters: tuple[str, ...]
    success_status: int
    success_schema: str
    success_headers: tuple[str, ...]
    error_codes: tuple[tuple[int, tuple[str, ...]], ...]


#: The eight published operations and their closed status/code matrix.
REVIEWED: Final[Mapping[str, ReviewedOperation]] = {
    "startConversation": ReviewedOperation(
        method="POST",
        template="/v1/conversations",
        scopes=("conversations:start",),
        request_media="application/json",
        request_schema="EmptyObjectRequest",
        query_parameters=(),
        header_parameters=("Idempotency-Key", "X-Teekirol-Subject"),
        path_parameters=(),
        success_status=201,
        success_schema="ConversationStart",
        success_headers=("Cache-Control", "Location", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope",)),
            (409, ("replay_unavailable",)),
            (413, ("payload_too_large",)),
            (415, ("unsupported_media_type",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "sendMessage": ReviewedOperation(
        method="POST",
        template="/v1/conversations/{conversationId}/messages",
        scopes=("conversations:send",),
        request_media="application/json",
        request_schema="SendMessageRequest",
        query_parameters=(),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId",),
        success_status=202,
        success_schema="Receipt",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope", "verification_required")),
            (404, ("not_found",)),
            (
                409,
                (
                    "message_conflict",
                    "turn_pending",
                    "replay_unavailable",
                    "intake_not_committed",
                    "verification_unavailable",
                ),
            ),
            (413, ("payload_too_large",)),
            (415, ("unsupported_media_type",)),
            (422, ("content_refused",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "listMessages": ReviewedOperation(
        method="GET",
        template="/v1/conversations/{conversationId}/messages",
        scopes=("conversations:read",),
        request_media=None,
        request_schema=None,
        query_parameters=("limit", "cursor"),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId",),
        success_status=200,
        success_schema="MessagePage",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request", "invalid_cursor")),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope", "verification_required")),
            (404, ("not_found",)),
            (413, ("payload_too_large",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "retryMessage": ReviewedOperation(
        method="POST",
        template="/v1/conversations/{conversationId}/messages/{clientMessageId}/retry",
        scopes=("conversations:send",),
        request_media=None,
        request_schema=None,
        query_parameters=(),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId", "clientMessageId"),
        success_status=202,
        success_schema="Receipt",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope",)),
            (404, ("not_found",)),
            (409, ("intake_not_committed", "replay_unavailable")),
            (413, ("payload_too_large",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "getConversation": ReviewedOperation(
        method="GET",
        template="/v1/conversations/{conversationId}",
        scopes=("conversations:read",),
        request_media=None,
        request_schema=None,
        query_parameters=(),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId",),
        success_status=200,
        success_schema="ConversationState",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope",)),
            (404, ("not_found",)),
            (413, ("payload_too_large",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "submitVerification": ReviewedOperation(
        method="POST",
        template="/v1/conversations/{conversationId}/verification",
        scopes=("conversations:verify",),
        request_media="application/json",
        request_schema="VerificationRequest",
        query_parameters=(),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId",),
        success_status=200,
        success_schema="VerificationResult",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope",)),
            (404, ("not_found",)),
            (409, ("verification_unavailable",)),
            (413, ("payload_too_large",)),
            (415, ("unsupported_media_type",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "retryVerification": ReviewedOperation(
        method="POST",
        template=(
            "/v1/conversations/{conversationId}/verification/{challengeId}"
            "/submissions/{submissionId}/retry"
        ),
        scopes=("conversations:verify",),
        request_media=None,
        request_schema=None,
        query_parameters=(),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId", "challengeId", "submissionId"),
        success_status=200,
        success_schema="VerificationResult",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope",)),
            (404, ("not_found",)),
            (409, ("verification_unavailable",)),
            (413, ("payload_too_large",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
    "requestHandoff": ReviewedOperation(
        method="POST",
        template="/v1/conversations/{conversationId}/handoff",
        scopes=("conversations:read", "conversations:send"),
        request_media="application/json",
        request_schema="EmptyObjectRequest",
        query_parameters=(),
        header_parameters=("X-Teekirol-Subject",),
        path_parameters=("conversationId",),
        success_status=200,
        success_schema="Handoff",
        success_headers=("Cache-Control", "X-Request-Id"),
        error_codes=(
            (400, ("invalid_request",)),
            (401, ("invalid_credential",)),
            (403, ("insufficient_scope", "verification_required")),
            (404, ("not_found",)),
            (409, ("handoff_closed",)),
            (413, ("payload_too_large",)),
            (415, ("unsupported_media_type",)),
            (429, ("rate_limited",)),
            (503, ("temporarily_unavailable",)),
        ),
    ),
}


# --------------------------------------------------------------------------- #
# Checkout locations and the shared vectors
# --------------------------------------------------------------------------- #


def _repository_root() -> Path:
    """Find the checkout carrying the artifact, the pin and the vectors."""

    for candidate in Path(__file__).resolve().parents:
        if (candidate / CONTRACT_RELATIVE).is_file() and (
            candidate / ACCEPTANCE_RELATIVE
        ).is_dir():
            return candidate
    raise RuntimeError("the checkout carrying the accepted artifact was not located")


REPOSITORY_ROOT: Final[Path] = _repository_root()
CONTRACT_PATH: Final[Path] = REPOSITORY_ROOT / CONTRACT_RELATIVE


def _load_adapter() -> Any:
    """Load the prepared-target adapter from its explicit checkout path."""

    path = REPOSITORY_ROOT / ACCEPTANCE_RELATIVE / "prepared_targets.py"
    spec = importlib.util.spec_from_file_location("accepted_prepared_targets", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"the prepared-target adapter at {path} could not be loaded")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


ADAPTER: Final[Any] = _load_adapter()
PREPARED_TARGETS: Final[tuple[Any, ...]] = ADAPTER.prepared_targets()


def _load_wire_oracle(document: Mapping[str, Any]) -> Any:
    """Load the mounted wire reading from its explicit checkout path.

    It is the module the mounted journey and the CLI lane read the real wire with,
    imported by path rather than by accident: ``-I`` prepends nothing, so both the
    reading and the request-target adapter it imports are named here. Its
    ``WireContract`` is built on the artifact of this checkout, so every call below
    is offline and no transport is involved.
    """

    directory = REPOSITORY_ROOT / ACCEPTANCE_RELATIVE
    if str(directory) not in sys.path:
        sys.path.insert(0, str(directory))
    path = directory / "wire_oracle.py"
    spec = importlib.util.spec_from_file_location("accepted_wire_oracle", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"the wire reading at {path} could not be loaded")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module.WireContract(document)


ACCEPTED_PIN, FROZEN_PIN, PIN_RECORD = load_pin(REPOSITORY_ROOT)
CONTRACT_BYTES: Final[bytes] = CONTRACT_PATH.read_bytes()
CONTRACT: Final[Mapping[str, Any]] = load_contract(CONTRACT_BYTES)
VALIDATOR: Final[Validator] = Validator(CONTRACT)
OPERATIONS: Final[Mapping[str, Operation]] = VALIDATOR.operations()
WIRE_CONTRACT: Final[Any] = _load_wire_oracle(CONTRACT)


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


class Recorder:
    """A scripted ``httpx.MockTransport`` that records requests at entry."""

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


def _client(recorded: Recorder) -> ConversationsClient:
    """Build a client that sends through ``recorded`` and never the network."""

    return ConversationsClient(
        base_url=BASE_URL,
        token=TOKEN,
        subject=SUBJECT,
        _transport=recorded.transport,
    )


def _json_response(
    status: int, body: object, headers: Mapping[str, str] | None = None
) -> httpx.Response:
    """One JSON answer carrying the declared response headers."""

    merged = dict(WIRE_HEADERS)
    if headers is not None:
        merged.update(headers)
    return httpx.Response(
        status, content=json.dumps(body).encode("utf-8"), headers=merged
    )


def _answer(
    operation: str, status: int, body: object
) -> tuple[dict[str, str], bytes]:
    """One synthetic wire answer: its headers and its exact body bytes."""

    headers = dict(WIRE_HEADERS)
    if operation == "startConversation" and status == 201:
        headers["location"] = f"/v1/conversations/{CONVERSATION_ID}"
    #: The accepted revision declares two more headers on their own answers:
    #: the bearer challenge on every 401 and one integer Retry-After on 429/503.
    if status == 401:
        headers["www-authenticate"] = "Bearer"
    if status in (429, 503):
        headers["retry-after"] = "1"
    return headers, json.dumps(body).encode("utf-8")


def _success_body(operation: str) -> dict[str, Any]:
    """One success body typed from the reviewed expectations."""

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
            "challenge": {"challengeId": CHALLENGE_ID, "expiresAt": EXPIRES_AT},
            "retrySubmissionId": SUBMISSION_ID,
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
    """The record the installed SDK must project from :func:`_success_body`."""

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
            challenge=teekirol_conversations.Challenge(
                challenge_id=CHALLENGE_ID, expires_at=EXPIRES_AT
            ),
            retry_submission_id=SUBMISSION_ID,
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


def _call(recorded: Recorder, operation: str) -> object:
    """Run one public entry point with the fixed synthetic identifiers."""

    async def scenario() -> object:
        async with _client(recorded) as client:
            return await _invoke(client, operation)

    return _run(scenario())


# --------------------------------------------------------------------------- #
# The accepted pin and the artifact identity
# --------------------------------------------------------------------------- #


def test_accepted_contract_pin_is_the_reviewed_revision() -> None:
    """The accepted pin is explicit, reviewed and separate from the tree."""

    assert ACCEPTED_PIN.git_blob == ACCEPTED_GIT_BLOB
    assert ACCEPTED_PIN.sha256 == ACCEPTED_SHA256
    assert ACCEPTED_PIN.bytes == ACCEPTED_BYTES
    assert (ACCEPTED_PIN.openapi, ACCEPTED_PIN.info_version) == ("3.1.0", "0.1.0")
    assert ACCEPTED_PIN.contract_status == "preview"
    assert PIN_RECORD["api_base_commit"] == ACCEPTED_API_BASE
    assert PIN_RECORD["combined_replay_commit"] == ACCEPTED_REPLAY
    #: The frozen baseline stays pinned and readable as provenance.
    assert FROZEN_PIN.git_blob == FROZEN_GIT_BLOB
    assert FROZEN_PIN.sha256 == FROZEN_SHA256
    assert FROZEN_PIN.bytes == FROZEN_BYTES
    #: The bytes on disk are the accepted revision, exactly.
    assert len(CONTRACT_BYTES) == ACCEPTED_BYTES
    assert hashlib.sha256(CONTRACT_BYTES).hexdigest() == ACCEPTED_SHA256
    assert _git_blob_sha1(CONTRACT_BYTES) == ACCEPTED_GIT_BLOB
    assert CONTRACT["openapi"] == "3.1.0"
    assert CONTRACT["info"]["version"] == "0.1.0"
    assert CONTRACT["x-teekirol-contract-status"] == "preview"
    assert CONTRACT["security"] == [{"bearerAuth": []}]


def test_accepted_contract_installed_resource_is_the_accepted_artifact() -> None:
    """The installed distribution ships the accepted artifact, byte for byte."""

    installed = _contract.contract_bytes()
    assert installed == CONTRACT_BYTES
    assert _contract.contract_sha256() == ACCEPTED_SHA256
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
    assert _git_blob_sha1(installed) == ACCEPTED_GIT_BLOB


def test_accepted_contract_loader_refuses_repeated_keys_including_statuses() -> None:
    """A repeated key stops the load, including numeric and quoted status keys."""

    with pytest.raises(Exception):
        load_contract(
            b"openapi: 3.1.0\n"
            b"paths:\n"
            b"  /v1/conversations:\n"
            b"    post:\n"
            b"      operationId: startConversation\n"
            b"      operationId: sendMessage\n"
        )
    with pytest.raises(Exception):
        load_contract(
            b"components:\n"
            b"  schemas:\n"
            b"    Cursor:\n"
            b"      type: string\n"
            b"      minLength: 1\n"
            b"      minLength: 2\n"
        )
    #: One status map spelling 200 once as a number and once as a string is
    #: one repeated member, so the load stops instead of keeping the last one.
    with pytest.raises(Exception):
        load_contract(
            b"paths:\n"
            b"  /v1/conversations:\n"
            b"    get:\n"
            b"      responses:\n"
            b"        200:\n"
            b"          description: first\n"
            b"        '200':\n"
            b"          description: second\n"
        )
    assert isinstance(VALIDATOR.resolver.document, Mapping)
    assert len(CONTRACT["paths"]) == 7
    assert len(OPERATIONS) == 8


def test_accepted_contract_references_resolve_locally() -> None:
    """Every reference of the accepted artifact is local and resolves."""

    references = list(VALIDATOR.resolver.iter_references(CONTRACT))
    assert len(references) > 100
    assert all(reference.startswith("#/") for reference in references)
    for reference in references:
        assert VALIDATOR.resolver.pointer(reference) is not None
    for rejected in (
        "#/components/schemas/Absent",
        "https://example.invalid/v1.yaml#/components/schemas/Cursor",
        "v1.yaml",
    ):
        with pytest.raises(OracleError):
            VALIDATOR.resolver.pointer(rejected)


def test_accepted_contract_uses_only_supported_schema_keywords() -> None:
    """The oracle implements every keyword the accepted routes use, and no more."""

    visited = assert_supported_keywords(CONTRACT)
    assert visited > 20
    asserting = schema_keywords(CONTRACT) - ANNOTATIONS
    assert asserting <= SUPPORTED_SCHEMA_KEYWORDS
    assert {
        "$ref",
        "type",
        "enum",
        "const",
        "properties",
        "required",
        "additionalProperties",
        "anyOf",
        "allOf",
        "items",
        "minLength",
        "maxLength",
        "maxProperties",
        "pattern",
        "format",
    } <= asserting
    #: An unimplemented keyword fails closed instead of being ignored.
    for unsupported in (
        {"oneOf": [{"type": "string"}]},
        {"not": {"type": "string"}},
        {"multipleOf": 2},
        {"minItems": 1},
        {"uniqueItems": True},
        {"dependentRequired": {"a": ["b"]}},
    ):
        with pytest.raises(OracleError):
            VALIDATOR.validate("value", unsupported)
    #: A deceptive branch: an unimplemented keyword nested inside a union that
    #: also carries a branch accepting the candidate is a preflight error, not a
    #: match. The same construct is refused while the document is inventoried.
    deceptive = {
        "anyOf": [
            {"type": "string"},
            {"anyOf": [{"type": "string"}], "oneOf": [{"type": "string"}]},
        ]
    }
    with pytest.raises(OracleError):
        VALIDATOR.validate("value", deceptive)
    with pytest.raises(OracleError):
        assert_supported_keywords({"components": {"schemas": {"Union": deceptive}}})
    #: A malformed declaration below a matching sibling stops the read as well.
    for malformed in (
        {"anyOf": [{"type": "string"}, {"properties": []}]},
        {"anyOf": [{"type": "string"}, {"required": "a"}]},
        {"anyOf": [{"type": "string"}, {"format": "email"}]},
        {"anyOf": [{"type": "string"}, {"items": "a"}]},
    ):
        with pytest.raises(OracleError):
            VALIDATOR.validate("value", malformed)


# --------------------------------------------------------------------------- #
# Operations, scopes, requests and the closed status/code matrix
# --------------------------------------------------------------------------- #


def test_accepted_contract_publishes_the_reviewed_operations() -> None:
    """Every derived operation equals the reviewed literal expectation."""

    assert set(OPERATIONS) == set(REVIEWED)
    for name, reviewed in REVIEWED.items():
        derived = OPERATIONS[name]
        assert (derived.method, derived.template) == (reviewed.method, reviewed.template)
        assert derived.scopes == reviewed.scopes
        assert derived.request_media == reviewed.request_media
        assert derived.request_schema == reviewed.request_schema
        assert sorted(derived.query_parameters) == sorted(reviewed.query_parameters)
        assert sorted(derived.header_parameters) == sorted(reviewed.header_parameters)
        assert sorted(derived.path_parameters) == sorted(reviewed.path_parameters)
        assert derived.success_status == reviewed.success_status
        assert derived.success_schema == reviewed.success_schema
        assert (
            tuple(sorted(derived.success_headers))
            == tuple(sorted(reviewed.success_headers))
        )
    #: Every actual scoped request matches exactly one published operation, and
    #: a method, a path item key or a response shape the surface does not
    #: publish is refused rather than derived away.
    for name, reviewed in REVIEWED.items():
        concrete = reviewed.template
        for parameter in reviewed.path_parameters:
            concrete = concrete.replace("{" + parameter + "}", PATH_VALUES[parameter])
        assert VALIDATOR.match_request(reviewed.method, concrete).operation_id == name
        with pytest.raises(OracleError):
            VALIDATOR.match_request("PUT", concrete)
    for item in (
        {"put": {}},
        {"delete": {"operationId": "deleteConversation"}},
        {"startConversation": {}},
        {"parameters": [{"name": "limit", "in": "query", "schema": {"type": "integer"}}]},
    ):
        document = {"components": {"schemas": {}}, "paths": {"/v1/conversations": item}}
        with pytest.raises(OracleError):
            Validator(document).operations()
    #: An undeclared key on a response object stops the derivation before any
    #: body is validated.
    document = {
        "components": {"schemas": {}},
        "paths": {
            "/v1/conversations": {
                "post": {
                    "operationId": "startConversation",
                    "x-teekirol-scopes": ["conversations:start"],
                    "x-teekirol-request-body": "zero-bytes",
                    "responses": {
                        "201": {
                            "description": "declared",
                            "content": {
                                "application/json": {"schema": {"type": "object"}}
                            },
                            "example": {},
                        }
                    },
                }
            }
        },
    }
    with pytest.raises(OracleError):
        Validator(document).operations()


#: The exact keys of every declared answer, and the headers each status carries.
RESPONSE_KEYS: Final[tuple[str, ...]] = ("content", "description", "headers")
STATUS_HEADERS: Final[Mapping[int, tuple[str, ...]]] = {
    200: ("Cache-Control", "X-Request-Id"),
    201: ("Cache-Control", "Location", "X-Request-Id"),
    202: ("Cache-Control", "X-Request-Id"),
    400: ("Cache-Control", "X-Request-Id"),
    401: ("Cache-Control", "WWW-Authenticate", "X-Request-Id"),
    403: ("Cache-Control", "X-Request-Id"),
    404: ("Cache-Control", "X-Request-Id"),
    409: ("Cache-Control", "X-Request-Id"),
    413: ("Cache-Control", "X-Request-Id"),
    415: ("Cache-Control", "X-Request-Id"),
    422: ("Cache-Control", "X-Request-Id"),
    429: ("Cache-Control", "Retry-After", "X-Request-Id"),
    503: ("Cache-Control", "Retry-After", "X-Request-Id"),
}

#: One concrete target string per path parameter, so every declared request
#: shape can be matched back to the one scoped operation it belongs to.
PATH_VALUES: Final[Mapping[str, str]] = {
    "conversationId": CONVERSATION_ID,
    "clientMessageId": CLIENT_MESSAGE_ID,
    "challengeId": CHALLENGE_ID,
    "submissionId": SUBMISSION_ID,
}


def test_accepted_contract_declares_the_reviewed_status_and_code_sets() -> None:
    """The per-operation status and error sets are closed and exact.

    The matrix is asserted in both directions: every status the artifact
    declares is in the reviewed set, and every reviewed status is declared with
    exactly its reviewed keys, headers and media.
    """

    for name, reviewed in REVIEWED.items():
        derived = OPERATIONS[name]
        expected = dict(reviewed.error_codes)
        assert dict(derived.error_codes) == expected, name
        assert set(derived.statuses) == set(expected) | {reviewed.success_status}
        assert len(derived.statuses) <= 11
        for status, codes in expected.items():
            assert 1 <= len(codes) <= 5, (name, status)
            assert all(code.islower() and "-" not in code for code in codes)
        #: The start answer alone carries a canonical Location.
        headers = derived.statuses[reviewed.success_status].headers
        assert ("Location" in headers) is (name == "startConversation")
        for status, spec in derived.statuses.items():
            assert spec.keys == RESPONSE_KEYS, (name, status)
            assert tuple(spec.headers) == STATUS_HEADERS[status], (name, status)
            #: Every declared response header is required, and each carries the
            #: declaration its value is decided by.
            assert spec.required_headers == spec.headers, (name, status)
            assert set(spec.header_schemas) == set(spec.headers), (name, status)
            assert spec.media == "application/json", (name, status)
            assert spec.schema is not None, (name, status)
    assert set(STATUS_HEADERS) == {
        status for operation in OPERATIONS.values() for status in operation.statuses
    }


# --------------------------------------------------------------------------- #
# Nullable branches and shape controls
# --------------------------------------------------------------------------- #


@dataclass(frozen=True, slots=True)
class ShapeControl:
    """One reviewed nullable member and the values its branch must decide."""

    schema: str
    member: str
    valid: object
    invalid: tuple[object, ...]


#: The reviewed nullable controls of the accepted revision.
SHAPE_CONTROLS: Final[tuple[ShapeControl, ...]] = (
    ShapeControl(
        schema="MessagePage",
        member="nextCursor",
        valid=CURSOR,
        invalid=("", 5, {}, [], True),
    ),
    ShapeControl(
        schema="ConversationState",
        member="challenge",
        valid={"challengeId": CHALLENGE_ID, "expiresAt": EXPIRES_AT},
        invalid=("c4d1e8a7-2f93-4b60-a5c8-1d7e3f9b0a42", 0, [], True),
    ),
    ShapeControl(
        schema="ConversationState",
        member="retrySubmissionId",
        valid=SUBMISSION_ID,
        invalid=("", 7, {}, [], True),
    ),
    ShapeControl(
        schema="ConversationState",
        member="handoff",
        valid={"status": "requested"},
        invalid=("requested", {}, {"status": "closed"}, [], True),
    ),
)


def _base_body(schema: str) -> dict[str, Any]:
    """One complete valid body for a shape-control schema."""

    if schema == "MessagePage":
        return {"messages": [], "nextCursor": CURSOR}
    return {
        "conversationId": CONVERSATION_ID,
        "createdAt": CREATED_AT,
        "access": "verified",
        "verificationState": "verified",
        "challenge": {"challengeId": CHALLENGE_ID, "expiresAt": EXPIRES_AT},
        "retrySubmissionId": SUBMISSION_ID,
        "handoff": {"status": "requested"},
    }


@pytest.mark.parametrize(
    "control", SHAPE_CONTROLS, ids=[control.member for control in SHAPE_CONTROLS]
)
def test_accepted_contract_nullable_branches_match_exhaustively(
    control: ShapeControl,
) -> None:
    """Null, a typed value, a missing member and a bad non-null value differ."""

    validator = VALIDATOR
    schema = {"$ref": f"#/components/schemas/{control.schema}"}
    #: A valid null is accepted for each of the four nullable members.
    null_body = _base_body(control.schema) | {control.member: None}
    validator.validate(null_body, schema)
    #: A valid typed value is accepted for each of them.
    typed_body = _base_body(control.schema) | {control.member: control.valid}
    validator.validate(typed_body, schema)
    #: A missing member is refused: these four are required.
    missing = _base_body(control.schema)
    del missing[control.member]
    with pytest.raises(OracleError):
        validator.validate(missing, schema)
    #: Every invalid non-null value is refused by the typed branch.
    for invalid in control.invalid:
        with pytest.raises(OracleError):
            validator.validate(
                _base_body(control.schema) | {control.member: invalid}, schema
            )
    #: Every invalid non-null value is refused for the member alone too.
    member_schema = VALIDATOR.resolver.schema(control.schema)["properties"][control.member]
    with pytest.raises(OracleError):
        validator.validate(control.valid, {"type": "null"})
    for invalid in control.invalid:
        with pytest.raises(OracleError):
            validator.validate(invalid, member_schema)


def test_accepted_contract_controls_cover_the_reviewed_nullable_members() -> None:
    """Exactly these four nullable members carry offline shape controls."""

    assert [control.member for control in SHAPE_CONTROLS] == [
        "nextCursor",
        "challenge",
        "retrySubmissionId",
        "handoff",
    ]
    assert [control.schema for control in SHAPE_CONTROLS] == [
        "MessagePage",
        "ConversationState",
        "ConversationState",
        "ConversationState",
    ]
    #: The accepted cursor branch requires a nonempty scalar, so both an empty
    #: and a non-scalar cursor are refused while an explicit null is accepted.
    cursor = {"$ref": "#/components/schemas/Cursor"}
    VALIDATOR.validate(None, {"type": "null"})
    VALIDATOR.validate(CURSOR, cursor)
    for rejected in ("", [], {}, 0, False):
        with pytest.raises(OracleError):
            VALIDATOR.validate(rejected, cursor)
    page = {"$ref": "#/components/schemas/MessagePage"}
    VALIDATOR.validate({"messages": [], "nextCursor": None}, page)
    with pytest.raises(OracleError):
        VALIDATOR.validate({"messages": [], "nextCursor": ""}, page)
    with pytest.raises(OracleError):
        VALIDATOR.validate({"messages": [], "nextCursor": ["v1.x"]}, page)
    _assert_credited_formats()


def _assert_credited_formats() -> None:
    """The credited uuid, date-time and Location formats decide their own shapes.

    This runs inside the shape-control case so the group keeps one case per
    reviewed behaviour it observes rather than one case per helper.
    """

    uuid = {"$ref": "#/components/schemas/UuidV4"}
    timestamp = {"$ref": "#/components/schemas/Timestamp"}
    VALIDATOR.validate(CONVERSATION_ID, uuid)
    VALIDATOR.validate(MESSAGE_ID_UPPER, {"$ref": "#/components/schemas/UuidServer"})
    VALIDATOR.validate(CREATED_AT, timestamp)
    for rejected in (
        CONVERSATION_ID.upper(),
        CONVERSATION_ID.replace("-", ""),
        CONVERSATION_ID[:-1],
        "",
    ):
        with pytest.raises(OracleError):
            VALIDATOR.validate(rejected, uuid)
    for rejected in (
        "2025-03-04 11:22:33.104Z",
        "2025-13-04T11:22:33.104Z",
        "2025-03-04T11:22:33.104",
        "not-a-timestamp",
    ):
        with pytest.raises(OracleError):
            VALIDATOR.validate(rejected, timestamp)
    #: `Location` is a relative reference to the created conversation, never an
    #: absolute URL and never an empty string.
    location = VALIDATOR.resolver.pointer("#/components/headers/Location")["schema"]
    VALIDATOR.validate(f"/v1/conversations/{CONVERSATION_ID}", location)
    for rejected in (
        f"https://partner.example/v1/conversations/{CONVERSATION_ID}",
        f"v1/conversations/{CONVERSATION_ID}",
        "/v1/conversations/not-a-uuid",
        "",
    ):
        with pytest.raises(OracleError):
            VALIDATOR.validate(rejected, location)


def test_accepted_contract_null_only_branches_refuse_every_non_null() -> None:
    """A branch that admits only null does not admit any other value."""

    null_only = {"type": "null"}
    union = {"anyOf": [{"type": "string"}, {"type": "null"}]}
    VALIDATOR.validate(None, null_only)
    VALIDATOR.validate(None, union)
    VALIDATOR.validate("", union)
    for rejected in (None, "", 0, False, {}, []):
        if rejected is None:
            continue
        with pytest.raises(OracleError):
            VALIDATOR.validate(rejected, null_only)
    for rejected in (0, False, {}, [], 1.5):
        with pytest.raises(OracleError):
            VALIDATOR.validate(rejected, union)


# --------------------------------------------------------------------------- #
# Prepared page targets at transport entry
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "case",
    PREPARED_TARGETS,
    ids=[case.case for case in PREPARED_TARGETS],
)
def test_accepted_contract_prepared_targets_match_fixed_bytes(case: Any) -> None:
    """The installed SDK puts the literal method, target and zero body on the wire.

    The expectation comes from the shared fixed vectors, not from the SDK: the
    captured target is compared to the literal ASCII bytes, and the captured
    query components are read back independently as a reference reading only.
    """

    recorded = Recorder(
        lambda request, index: _json_response(200, {"messages": [], "nextCursor": None})
    )
    page = _run(_run_list_messages(recorded, case.limit, case.cursor))
    assert page.next_cursor is None
    request = recorded.only
    assert request.method == "GET"
    target = request.url.raw_path.decode("ascii")
    assert target == case.target
    assert target.startswith(f"/v1/conversations/{CONVERSATION_ID}/messages")
    assert request.content == b""
    assert request.headers.get_list("content-type") == []
    assert request.headers.get_list("accept") == ["application/json"]
    assert request.headers.get_list("authorization") == [f"Bearer {TOKEN}"]
    assert request.headers.get_list("x-teekirol-subject") == [SUBJECT]
    #: The suffix is read back independently of the SDK that produced it.
    path, reference_values = ADAPTER.parse_target(target)
    assert path == f"/v1/conversations/{CONVERSATION_ID}/messages"
    assert dict(reference_values) == dict(case.decoded)
    query = request.url.query.decode("ascii")
    pairs = parse_suffix(f"?{query}" if query else "")
    assert [name for name, _value in pairs] == list(dict(case.decoded))
    for name, value in pairs:
        assert ADAPTER.decode_query_component(value) == case.decoded[name]


async def _run_list_messages(
    recorded: Recorder, limit: int | None, cursor: str | None
) -> MessagePage:
    kwargs: dict[str, Any] = {"conversation_id": CONVERSATION_ID}
    if limit is not None:
        kwargs["limit"] = limit
    if cursor is not None:
        kwargs["cursor"] = cursor
    async with _client(recorded) as client:
        return await client.list_messages(**kwargs)


def test_accepted_contract_reference_decoding_matches_fixed_values() -> None:
    """The independent reference reading agrees with the shared literals."""

    pairs = ADAPTER.reference_decode_pairs()
    assert [escaped for escaped, _value in pairs] == ["+", "%2B", "%20", "%252B", "%C3%A9%F0%9F%98%80"]
    for escaped, value in pairs:
        assert ADAPTER.decode_query_component(escaped) == value
    rejections = ADAPTER.reference_decode_rejections()
    assert list(rejections) == ["%G1", "%C3"]
    for escaped in rejections:
        with pytest.raises(ADAPTER.QueryDecodeError):
            ADAPTER.decode_query_component(escaped)


def test_accepted_contract_refuses_invalid_page_queries_before_io() -> None:
    """An empty, null, non-string or surrogate cursor is refused with no send."""

    async def scenario() -> None:
        async with _client(Recorder()) as client:
            for cursor in ("", "\ud800", "\udc00", "v1.\ud83d"):
                with pytest.raises(Exception):
                    await client.list_messages(
                        conversation_id=CONVERSATION_ID, cursor=cursor
                    )
            for cursor in (None, 42, ["v1.x"], {"cursor": "v1.x"}):
                with pytest.raises(Exception):
                    await client.list_messages(
                        conversation_id=CONVERSATION_ID, cursor=cursor  # type: ignore[arg-type]
                    )
            for limit in (0, -1, True, 10**6, 1.5):
                with pytest.raises(Exception):
                    await client.list_messages(
                        conversation_id=CONVERSATION_ID, limit=limit  # type: ignore[arg-type]
                    )

    _run(scenario())


# --------------------------------------------------------------------------- #
# Wire answers are validated before any projection is compared
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("operation", sorted(REVIEWED))
def test_accepted_contract_validates_wire_answers_before_projection(
    operation: str,
) -> None:
    """The declared status, response headers and body are checked first."""

    reviewed = REVIEWED[operation]
    headers, body = _answer(operation, reviewed.success_status, _success_body(operation))
    decoded = VALIDATOR.validate_answer(
        OPERATIONS[operation], reviewed.success_status, headers, body
    )
    assert isinstance(decoded, Mapping)
    #: A declared header is required by the oracle: the answer is refused.
    for name in reviewed.success_headers:
        missing = {key: value for key, value in headers.items() if key != name.lower()}
        with pytest.raises(OracleError):
            VALIDATOR.validate_answer(
                OPERATIONS[operation], reviewed.success_status, missing, body
            )
    #: An undeclared status is refused before the body is looked at.
    with pytest.raises(OracleError):
        VALIDATOR.validate_answer(OPERATIONS[operation], 599, headers, body)
    #: The media, the cache directive and a declared header value are compared.
    for changed in (
        {**headers, "content-type": "text/plain"},
        {key: value for key, value in headers.items() if key != "content-type"},
        {**headers, "cache-control": "no-store, max-age=60"},
        {**headers, "cache-control": "max-age=60"},
        {**headers, "x-request-id": "not-a-request-id"},
    ):
        with pytest.raises(OracleError):
            VALIDATOR.validate_answer(
                OPERATIONS[operation], reviewed.success_status, changed, body
            )
    #: Now the installed SDK must project exactly the validated body.
    recorded = Recorder(
        lambda request, index: httpx.Response(
            reviewed.success_status, content=body, headers=headers
        )
    )
    projected = _call(recorded, operation)
    assert projected == _success_record(operation)
    assert recorded.count == 1


def test_accepted_contract_keeps_each_reviewed_code_inside_its_status() -> None:
    """Every reviewed code is declared under its own status, and only there."""

    for operation, reviewed in REVIEWED.items():
        for status, codes in reviewed.error_codes:
            for code in codes:
                headers, body = _answer(
                    operation,
                    status,
                    {"error": {"code": code, "requestId": REQUEST_ID}},
                )
                VALIDATOR.validate_answer(OPERATIONS[operation], status, headers, body)
                recorded = Recorder(
                    lambda request, index, headers=headers, status=status, body=body: httpx.Response(
                        status, content=body, headers=headers
                    )
                )
                with pytest.raises(ConversationsError) as failure:
                    _call(recorded, operation)
                assert (failure.value.status, failure.value.code) == (status, code)
                #: The error body and the header carry one and the same id.
                drifted = {**headers, "x-request-id": MESSAGE_ID}
                with pytest.raises(OracleError):
                    VALIDATOR.validate_answer(
                        OPERATIONS[operation], status, drifted, body
                    )
        #: One code outside the declared set is refused by the oracle and by
        #: the installed SDK's own envelope reader alike.
        status, codes = reviewed.error_codes[0]
        stray = "not_found" if "not_found" not in codes else "invalid_cursor"
        headers, body = _answer(
            operation, status, {"error": {"code": stray, "requestId": REQUEST_ID}}
        )
        with pytest.raises(OracleError):
            VALIDATOR.validate_answer(OPERATIONS[operation], status, headers, body)
        recorded = Recorder(
            lambda request, index, headers=headers, status=status, body=body: httpx.Response(
                status, content=body, headers=headers
            )
        )
        with pytest.raises(ConversationsError):
            _call(recorded, operation)


def test_accepted_contract_refuses_unreviewed_success_shapes_on_the_wire() -> None:
    """A wire answer the oracle refuses is refused by the installed SDK too."""

    page = {"$ref": "#/components/schemas/MessagePage"}
    for next_cursor in ("", [], {}):
        body = json.dumps({"messages": [], "nextCursor": next_cursor}).encode("utf-8")
        with pytest.raises(OracleError):
            VALIDATOR.validate_answer(OPERATIONS["listMessages"], 200, dict(WIRE_HEADERS), body)
        recorded = Recorder(
            lambda request, index, body=body: httpx.Response(
                200, content=body, headers=dict(WIRE_HEADERS)
            )
        )
        with pytest.raises(ConversationsError):
            _call(recorded, "listMessages")
    #: An explicit null is valid on both sides of that comparison.
    body = json.dumps({"messages": [], "nextCursor": None}).encode("utf-8")
    assert VALIDATOR.validate_answer(
        OPERATIONS["listMessages"], 200, dict(WIRE_HEADERS), body
    ) == {"messages": [], "nextCursor": None}
    recorded = Recorder(
        lambda request, index, body=body: httpx.Response(
            200, content=body, headers=dict(WIRE_HEADERS)
        )
    )
    page_record = _call(recorded, "listMessages")
    assert page_record == MessagePage(messages=(), next_cursor=None)
    VALIDATOR.validate({"messages": [], "nextCursor": None}, page)


# --------------------------------------------------------------------------- #
# Offline controls through the mounted wire reading
# --------------------------------------------------------------------------- #


def _grouped_wire_headers(
    overrides: Mapping[str, Sequence[str]] | None = None,
) -> dict[str, list[str]]:
    """The declared headers of one accepted answer, as a transport groups them."""

    grouped = {name: [value] for name, value in WIRE_HEADERS.items()}
    if overrides is not None:
        grouped.update(
            {name.lower(): [str(value) for value in values] for name, values in overrides.items()}
        )
    return grouped


def _page_wire_body(next_cursor: object, *, escaped: bool = True) -> bytes:
    """One listMessages 200 body; escaped keeps it ASCII, otherwise it is real UTF-8."""

    return json.dumps(
        {"messages": [], "nextCursor": next_cursor}, ensure_ascii=escaped
    ).encode("utf-8")


def test_accepted_contract_wire_cursor_strings_are_unicode_scalars() -> None:
    """The wire reading refuses a non-scalar cursor before any projection.

    The constraint belongs to the component ``Cursor`` resolves to, including the
    nullable ``nextCursor`` branch it is reached through, so an isolated surrogate —
    escaped, since no literal one encodes as UTF-8 — is refused, while a valid null,
    an escaped surrogate *pair* that decodes to one scalar, and a literal
    supplementary scalar or literal U+FFFD are accepted.
    """

    operation = "listMessages"
    headers = _grouped_wire_headers()
    for accepted in (None, CURSOR, "v1.\U0001f600", "v1.\ufffd", "\ud83d\ude00"):
        body = _page_wire_body(accepted)
        assert body.isascii()
        assert WIRE_CONTRACT.check_response(operation, 200, headers, body) == [], repr(accepted)
    #: The same scalars sent as the UTF-8 they are, not as escapes, are accepted too.
    for literal in ("v1.\U0001f600", "\ufffd", "\U0001f600\ufffd"):
        body = _page_wire_body(literal, escaped=False)
        assert not body.isascii()
        assert body.decode("utf-8").find(literal) != -1
        assert WIRE_CONTRACT.check_response(operation, 200, headers, body) == [], literal
    #: Each refusal names a field position only; no cursor value is echoed.
    for refused in ("\ud800", "\udc00", "v1.\ud83d", "v1.\udfff"):
        body = _page_wire_body(refused)
        assert body.isascii()
        issues = WIRE_CONTRACT.check_response(operation, 200, headers, body)
        assert issues, body
        assert all("\ud800" not in issue and "\udc00" not in issue for issue in issues)
    #: The same bytes are refused by the offline reader the wire reading reuses.
    for refused in ("\ud800", "v1.\udc00"):
        with pytest.raises(OracleError):
            VALIDATOR.validate_answer(
                OPERATIONS[operation], 200, dict(WIRE_HEADERS), _page_wire_body(refused)
            )


def test_accepted_contract_wire_message_text_keeps_ordinary_strings() -> None:
    """The scalar rule stays on Cursor and never reaches ordinary message text."""

    message = {
        "messageId": MESSAGE_ID,
        "role": "customer",
        "createdAt": CREATED_AT,
        "text": "My \ud800 card was declined.",
    }
    body = json.dumps(
        {"messages": [message], "nextCursor": None}, ensure_ascii=True
    ).encode("utf-8")
    assert body.isascii()
    assert WIRE_CONTRACT.check_response(
        "listMessages", 200, _grouped_wire_headers(), body
    ) == []
    #: The offline reader agrees, and the cursor beside it is still decided.
    assert isinstance(
        VALIDATOR.validate_answer(OPERATIONS["listMessages"], 200, dict(WIRE_HEADERS), body),
        Mapping,
    )
    refused = json.dumps(
        {"messages": [message], "nextCursor": "\ud800"}, ensure_ascii=True
    ).encode("utf-8")
    assert WIRE_CONTRACT.check_response(
        "listMessages", 200, _grouped_wire_headers(), refused
    )
    #: A supplementary scalar and U+FFFD are ordinary text wherever they arrive: sent
    #: as the UTF-8 they are, both in a message and beside a valid cursor.
    literal = dict(message, text="My \U0001f600 card was declined \ufffd.")
    body = _page_wire_body(CURSOR, next_cursor=None) if False else json.dumps(
        {"messages": [literal], "nextCursor": f"{CURSOR}\U0001f600\ufffd"},
        ensure_ascii=False,
    ).encode("utf-8")
    assert not body.isascii()
    assert WIRE_CONTRACT.check_response(
        "listMessages", 200, _grouped_wire_headers(), body
    ) == []


def test_accepted_contract_wire_header_cardinality_follows_field_semantics() -> None:
    """A repeated singleton field is refused; a repeatable one is still read.

    Every received value reaches the strict answer reader, so a conflicting
    ``X-Request-Id`` whose first value matches the envelope, a contradictory or
    merely repeated ``Content-Type``, and a repeated ``Location`` or
    ``Retry-After`` are refusals rather than the first value silently taken.
    """

    page = _page_wire_body(None)
    assert WIRE_CONTRACT.check_response(
        "listMessages", 200, _grouped_wire_headers(), page
    ) == []
    #: One field, whatever the case of its name, is still one field.
    assert WIRE_CONTRACT.check_response(
        "listMessages",
        200,
        {
            "Cache-Control": ["no-store"],
            "Content-Type": ["application/json"],
            "X-Request-ID": [REQUEST_ID],
        },
        page,
    ) == []
    refusal = json.dumps(
        {"error": {"code": "invalid_cursor", "requestId": REQUEST_ID}}, ensure_ascii=True
    ).encode("utf-8")
    assert WIRE_CONTRACT.check_response(
        "listMessages", 400, _grouped_wire_headers(), refusal
    ) == []
    #: The first id matches the envelope and the second conflicts with it: the
    #: pair is kept until the field's own cardinality is decided.
    duplicated = _grouped_wire_headers({"x-request-id": [REQUEST_ID, MESSAGE_ID]})
    issues = WIRE_CONTRACT.check_response("listMessages", 400, duplicated, refusal)
    assert issues, "a repeated X-Request-Id must be refused"
    assert all(MESSAGE_ID not in issue and REQUEST_ID not in issue for issue in issues)
    #: Two media contradict each other, and one media sent twice is still one
    #: field received more than once.
    for media in (
        ["application/json", "text/plain"],
        ["application/json", "application/json"],
    ):
        assert WIRE_CONTRACT.check_response(
            "listMessages", 400, _grouped_wire_headers({"content-type": media}), refusal
        ), media
    #: The remaining singletons are refused where their own answers declare them.
    started = json.dumps(
        {"conversationId": CONVERSATION_ID, "createdAt": CREATED_AT}, ensure_ascii=True
    ).encode("utf-8")
    location = f"/v1/conversations/{CONVERSATION_ID}"
    assert WIRE_CONTRACT.check_response(
        "startConversation", 201, _grouped_wire_headers({"location": [location]}), started
    ) == []
    assert WIRE_CONTRACT.check_response(
        "startConversation",
        201,
        _grouped_wire_headers({"location": [location, location]}),
        started,
    )
    limited = json.dumps(
        {"error": {"code": "rate_limited", "requestId": REQUEST_ID}}, ensure_ascii=True
    ).encode("utf-8")
    assert WIRE_CONTRACT.check_response(
        "listMessages", 429, _grouped_wire_headers({"retry-after": ["1"]}), limited
    ) == []
    assert WIRE_CONTRACT.check_response(
        "listMessages", 429, _grouped_wire_headers({"retry-after": ["1", "2"]}), limited
    )
    #: A repeatable field legitimately repeats, and the cache policy is still
    #: exactly one no-store once every received value is read.
    challenge = _grouped_wire_headers(
        {"www-authenticate": ["Bearer", 'Bearer error="invalid_token"']}
    )
    unauthorised = json.dumps(
        {"error": {"code": "invalid_credential", "requestId": REQUEST_ID}}, ensure_ascii=True
    ).encode("utf-8")
    assert WIRE_CONTRACT.check_response(
        "startConversation", 401, challenge, unauthorised
    ) == []
    assert WIRE_CONTRACT.check_response(
        "listMessages",
        200,
        _grouped_wire_headers({"cache-control": ["no-store", "max-age=60"]}),
        page,
    )
    #: The flat mapping the offline callers already write is read the same way,
    #: and it is never split one character at a time.
    assert WIRE_CONTRACT.check_response(
        "listMessages", 200, dict(WIRE_HEADERS), page
    ) == []
    assert isinstance(
        VALIDATOR.validate_answer(OPERATIONS["listMessages"], 200, dict(WIRE_HEADERS), page),
        Mapping,
    )
