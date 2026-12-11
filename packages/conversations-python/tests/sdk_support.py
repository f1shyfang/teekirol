"""Shared fixtures for the phase 2 SDK tests.

Everything here is synthetic and local: fixed identifiers, one origin, one
credential, one subject and scripted responses served by an ordinary in-process
``httpx.MockTransport``. No server, network, database, provider, fixture ledger,
cookie jar or environment variable is involved, and the SDK's own serializer is
never used to build an expectation.

The transport records every request exactly as the client handed it over, so an
assertion can compare the prepared request-target bytes, the header fields and
the entity bytes at transport entry.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncIterator, Callable, Coroutine, TypeVar

import httpx

from teekirol_conversations import ConversationsClient

T = TypeVar("T")

BASE_URL = "https://partner.example"
ORIGIN = "https://partner.example"
CONVERSATION_ID = "8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31"
START_KEY = "5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47"
CLIENT_MESSAGE_ID = "2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8"
CHALLENGE_ID = "c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
SUBMISSION_ID = "9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a"
MESSAGE_ID = "7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07"
MESSAGE_ID_UPPER = "7A3F2B91-0C6D-4E58-B3A9-1F2D4C6E8A07"
REQUEST_ID = "0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d"
REQUEST_ID_UPPER = "0F1E2D3C-4B5A-4697-8C8D-9E0F1A2B3C4D"
OTHER_REQUEST_ID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
CURSOR = "v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU"
CREATED_AT = "2025-01-15T09:30:00.000Z"
ACCEPTED_AT = "2025-01-15T09:30:02.417Z"
EXPIRES_AT = "2025-01-15T09:35:00.000Z"
SUBJECT = "partner-alias_9f3c2a"
TOKEN = f"tkc_{CONVERSATION_ID}.{'A' * 43}"
TEXT = "My card was declined twice this morning."

#: Failure code/status pairs of the frozen contract, as literal test data.
WIRE_CODE_STATUS = (
    ("invalid_request", 400),
    ("invalid_cursor", 400),
    ("invalid_credential", 401),
    ("insufficient_scope", 403),
    ("verification_required", 403),
    ("not_found", 404),
    ("message_conflict", 409),
    ("intake_not_committed", 409),
    ("replay_unavailable", 409),
    ("verification_unavailable", 409),
    ("handoff_closed", 409),
    ("turn_pending", 409),
    ("payload_too_large", 413),
    ("unsupported_media_type", 415),
    ("content_refused", 422),
    ("rate_limited", 429),
    ("temporarily_unavailable", 503),
)


def run(coroutine: Coroutine[Any, Any, T]) -> T:
    """Run one coroutine on a fresh event loop with stdlib asyncio only."""
    return asyncio.run(coroutine)


def make_client(recorder: Recorder, **overrides: Any) -> ConversationsClient:
    """Build a client that sends through ``recorder``."""
    options: dict[str, Any] = {
        "base_url": BASE_URL,
        "token": TOKEN,
        "subject": SUBJECT,
        "_transport": recorder.transport,
    }
    options.update(overrides)
    return ConversationsClient(**options)


def sdk_headers(
    *, json_body: bool = False, idempotency_key: str | None = None
) -> dict[str, str]:
    """The exact header fields the SDK contributes to one request."""
    headers = {
        "accept": "application/json",
        "authorization": f"Bearer {TOKEN}",
        "x-teekirol-subject": SUBJECT,
    }
    if json_body:
        headers["content-type"] = "application/json"
    if idempotency_key is not None:
        headers["idempotency-key"] = idempotency_key
    return headers


class Recorder:
    """A scripted ``httpx.MockTransport`` that records requests at entry.

    Each step is a callable ``(request, index) -> httpx.Response``; the last step
    repeats. A recorder with no steps fails loudly if anything is sent, which is
    what the local-validation cases need.
    """

    def __init__(self, *steps: Callable[[httpx.Request, int], httpx.Response]) -> None:
        self.requests: list[httpx.Request] = []
        self.responses: list[httpx.Response] = []
        self._steps = steps
        self.transport = httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        index = len(self.requests)
        self.requests.append(request)
        if not self._steps:
            raise AssertionError("the transport must not be called")
        step = self._steps[min(index, len(self._steps) - 1)]
        response = step(request, index)
        self.responses.append(response)
        return response

    @property
    def count(self) -> int:
        return len(self.requests)

    @property
    def only(self) -> httpx.Request:
        assert self.count == 1, self.count
        return self.requests[0]


def fixed(response: httpx.Response) -> Callable[[httpx.Request, int], httpx.Response]:
    """One step that always answers with the same response object."""
    return lambda request, index: response


def sequence(*bodies: httpx.Response) -> tuple[Callable[[httpx.Request, int], httpx.Response], ...]:
    """One step per response, which lets a test script a recovery attempt."""
    return tuple(fixed(response) for response in bodies)


def json_response(
    status: int,
    body: object,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    """An ordinary JSON answer carrying a valid request ID header."""
    merged = {"content-type": "application/json", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(status, content=json.dumps(body).encode("utf-8"), headers=merged)


def raw_response(
    status: int, body: bytes, headers: dict[str, str] | None = None
) -> httpx.Response:
    """A non-JSON answer, still carrying a valid request ID header."""
    merged = {"content-type": "text/plain", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(status, content=body, headers=merged)


def error_response(
    status: int,
    code: str,
    *,
    request_id: str = REQUEST_ID,
    header_request_id: str | None = None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    """The exact closed failure envelope, with a matching request ID header."""
    merged = {"x-request-id": request_id if header_request_id is None else header_request_id}
    if headers is not None:
        merged.update(headers)
    return json_response(status, {"error": {"code": code, "requestId": request_id}}, merged)


def envelope(code: str, request_id: str = REQUEST_ID) -> dict[str, object]:
    """The closed failure envelope as data."""
    return {"error": {"code": code, "requestId": request_id}}


def start_body() -> dict[str, object]:
    return {"conversationId": CONVERSATION_ID, "createdAt": CREATED_AT}


def receipt_body() -> dict[str, object]:
    return {
        "conversationId": CONVERSATION_ID,
        "clientMessageId": CLIENT_MESSAGE_ID,
        "messageId": MESSAGE_ID,
        "acceptedAt": ACCEPTED_AT,
        "status": "accepted",
    }


def state_body(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "conversationId": CONVERSATION_ID,
        "createdAt": CREATED_AT,
        "access": "empty",
        "verificationState": "answerable",
        "challenge": {"challengeId": CHALLENGE_ID, "expiresAt": EXPIRES_AT},
        "retrySubmissionId": SUBMISSION_ID,
        "handoff": None,
    }
    body.update(overrides)
    return body


def locked_state_body() -> dict[str, object]:
    return {
        "conversationId": CONVERSATION_ID,
        "createdAt": CREATED_AT,
        "access": "locked",
        "verificationState": "unavailable",
        "challenge": None,
        "retrySubmissionId": None,
        "handoff": None,
    }


def page_body(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "messages": [
            {
                "messageId": MESSAGE_ID,
                "role": "customer",
                "createdAt": ACCEPTED_AT,
                "text": TEXT,
            },
            {
                "messageId": MESSAGE_ID_UPPER,
                "role": "assistant",
                "createdAt": EXPIRES_AT,
                "text": "This message is withheld.",
            },
        ],
        "nextCursor": CURSOR,
    }
    body.update(overrides)
    return body


def streamed_response(
    chunks: tuple[bytes, ...],
    *,
    status: int = 200,
    headers: dict[str, str] | None = None,
    stall: float = 0.0,
) -> tuple[httpx.Response, dict[str, bool]]:
    """A chunked body plus a flag that records whether the stream was closed."""
    closed = {"value": False}

    async def body() -> AsyncIterator[bytes]:
        try:
            for chunk in chunks:
                yield chunk
                if stall:
                    await asyncio.sleep(stall)
        finally:
            closed["value"] = True

    merged = {"content-type": "application/json", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(status, content=body(), headers=merged), closed


class _BodyStream(httpx.AsyncByteStream):
    """One eager body whose close is the only interesting behaviour."""

    def __init__(self, payload: bytes, *, stall: bool) -> None:
        self._payload = payload
        self._stall = stall
        self.attempted = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self._payload

    async def aclose(self) -> None:
        self.attempted = True
        if self._stall:
            await asyncio.sleep(30.0)
        raise httpx.ReadError("synthetic close failure")


def uncloseable_response(
    payload: bytes,
    *,
    status: int = 200,
    headers: dict[str, str] | None = None,
    stall: bool = False,
) -> httpx.Response:
    """A response whose stream fails or hangs the moment it is closed.

    ``stream=`` is used deliberately: ``content=`` would wrap the stream, and the
    point of these cases is the SDK's own close, not the reader's.
    """
    merged = {"content-type": "application/json", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(
        status, stream=_BodyStream(payload, stall=stall), headers=merged
    )


def close_attempted(response: httpx.Response) -> bool:
    """True when the response's private stream had its close attempted."""
    return bool(getattr(response.stream, "attempted", False))


class ScriptedClock:
    """A monotonic clock whose values a test supplies in order."""

    def __init__(self, *values: float) -> None:
        assert values, "a scripted clock needs at least one value"
        self._values = list(values)
        self.calls = 0

    def __call__(self) -> float:
        self.calls += 1
        if len(self._values) > 1:
            return self._values.pop(0)
        return self._values[0]
