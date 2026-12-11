"""Ordinary mock-transport matrix for the eight awaited client operations.

Each case injects one ``httpx.MockTransport`` into the entered client, so the
assertions run at transport entry: the prepared request-target bytes, the header
fields the SDK contributes, the entity bytes, the number of attempts, the returned
records, and the typed failure for every contract and non-contract answer. No
server, network, fixture, provider, database or credential store is involved.

The deadline cases use a scripted monotonic clock for the pre-dispatch and
post-read boundaries and one very short real budget for the stalled-body case;
both drive the same code path as production.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import time
import traceback

import httpx
import pytest

from sdk_support import (
    ACCEPTED_AT,
    BASE_URL,
    CHALLENGE_ID,
    CLIENT_MESSAGE_ID,
    CONVERSATION_ID,
    CREATED_AT,
    CURSOR,
    EXPIRES_AT,
    MESSAGE_ID,
    MESSAGE_ID_UPPER,
    ORIGIN,
    OTHER_REQUEST_ID,
    REQUEST_ID,
    REQUEST_ID_UPPER,
    START_KEY,
    SUBMISSION_ID,
    SUBJECT,
    TEXT,
    TOKEN,
    WIRE_CODE_STATUS,
    Recorder,
    broken_stream_response,
    close_attempted,
    compressed_close_fault_response,
    envelope,
    error_response,
    fixed,
    json_response,
    locked_state_body,
    make_client,
    page_body,
    preclosed_response,
    raw_response,
    receipt_body,
    run,
    sdk_headers,
    sequence,
    start_body,
    state_body,
    streamed_response,
    uncloseable_response,
    ScriptedClock,
)
from teekirol_conversations.client import _Plan
from teekirol_conversations.validation import OMITTED, project_message_page
from teekirol_conversations import (
    Challenge,
    ConversationMessage,
    ConversationStart,
    ConversationState,
    ConversationsAbortError,
    ConversationsClient,
    ConversationsError,
    ConversationsInputError,
    ConversationsNetworkError,
    ConversationsResponseError,
    HandoffResult,
    MessagePage,
    MessageReceipt,
    VerificationResult,
)

BASE_PATH = f"/v1/conversations/{CONVERSATION_ID}"
COMMON_HEADER_NAMES = (
    "accept",
    "authorization",
    "x-teekirol-subject",
    "content-type",
    "idempotency-key",
)


def assert_prepared(
    request: httpx.Request,
    *,
    method: str,
    target: bytes,
    json_body: bool = False,
    idempotency_key: str | None = None,
    body: bytes | None = None,
) -> None:
    """Compare one prepared request with the frozen wire expectation."""
    assert request.method == method
    assert request.url.raw_path == target, request.url.raw_path
    assert f"{request.url.scheme}://{request.url.host}" == ORIGIN
    expected = sdk_headers(json_body=json_body, idempotency_key=idempotency_key)
    for name in COMMON_HEADER_NAMES:
        values = request.headers.get_list(name)
        if name in expected:
            assert values == [expected[name]], (name, values)
        else:
            assert values == [], (name, values)
    assert request.headers.get_list("cookie") == []
    assert request.headers.get_list("forwarded") == []
    assert request.headers.get_list("proxy-authorization") == []
    assert request.headers.get_list("x-forwarded-for") == []
    if body is None:
        assert request.content == b""
    else:
        assert request.content == body


# --------------------------------------------------------------------------- #
# The eight operations
# --------------------------------------------------------------------------- #


def test_start_conversation_posts_the_empty_body_and_the_retained_key() -> None:
    recorder = Recorder(fixed(json_response(201, start_body(), {"location": f"{BASE_PATH}"})))

    async def scenario() -> ConversationStart:
        async with make_client(recorder) as client:
            return await client.start_conversation(idempotency_key=START_KEY)

    started = run(scenario())
    assert started == ConversationStart(conversation_id=CONVERSATION_ID, created_at=CREATED_AT)
    assert recorder.count == 1
    assert_prepared(
        recorder.only,
        method="POST",
        target=b"/v1/conversations",
        json_body=True,
        idempotency_key=START_KEY,
        body=b"{}",
    )


def test_send_message_posts_exactly_the_client_id_and_text() -> None:
    recorder = Recorder(fixed(json_response(202, receipt_body())))

    async def scenario() -> MessageReceipt:
        async with make_client(recorder) as client:
            return await client.send_message(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                text=TEXT,
            )

    receipt = run(scenario())
    assert receipt == MessageReceipt(
        conversation_id=CONVERSATION_ID,
        client_message_id=CLIENT_MESSAGE_ID,
        message_id=MESSAGE_ID,
        accepted_at=ACCEPTED_AT,
        status="accepted",
    )
    assert_prepared(
        recorder.only,
        method="POST",
        target=f"{BASE_PATH}/messages".encode(),
        json_body=True,
        body=json.dumps(
            {"clientMessageId": CLIENT_MESSAGE_ID, "text": TEXT}, separators=(",", ":")
        ).encode(),
    )
    assert recorder.only.headers.get_list("idempotency-key") == []


def test_retry_message_posts_a_bodyless_retry() -> None:
    recorder = Recorder(fixed(json_response(202, receipt_body())))

    async def scenario() -> MessageReceipt:
        async with make_client(recorder) as client:
            return await client.retry_message(
                conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
            )

    assert run(scenario()).message_id == MESSAGE_ID
    assert_prepared(
        recorder.only,
        method="POST",
        target=f"{BASE_PATH}/messages/{CLIENT_MESSAGE_ID}/retry".encode(),
    )


def test_get_conversation_reads_one_state_with_zero_bytes() -> None:
    recorder = Recorder(fixed(json_response(200, state_body())))

    async def scenario() -> ConversationState:
        async with make_client(recorder) as client:
            return await client.get_conversation(conversation_id=CONVERSATION_ID)

    state = run(scenario())
    assert state == ConversationState(
        conversation_id=CONVERSATION_ID,
        created_at=CREATED_AT,
        access="empty",
        verification_state="answerable",
        challenge=Challenge(challenge_id=CHALLENGE_ID, expires_at=EXPIRES_AT),
        retry_submission_id=SUBMISSION_ID,
        handoff=None,
    )
    assert_prepared(recorder.only, method="GET", target=BASE_PATH.encode())


def test_get_conversation_accepts_the_locked_state_with_explicit_nulls() -> None:
    recorder = Recorder(fixed(json_response(200, locked_state_body())))

    async def scenario() -> ConversationState:
        async with make_client(recorder) as client:
            return await client.get_conversation(conversation_id=CONVERSATION_ID)

    state = run(scenario())
    assert (state.access, state.verification_state) == ("locked", "unavailable")
    assert state.challenge is None
    assert state.retry_submission_id is None
    assert state.handoff is None


def test_list_messages_pages_with_the_supplied_query() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))

    async def scenario() -> MessagePage:
        async with make_client(recorder) as client:
            return await client.list_messages(
                conversation_id=CONVERSATION_ID, limit=25, cursor=CURSOR
            )

    page = run(scenario())
    assert isinstance(page.messages, tuple)
    assert page.messages[0] == ConversationMessage(
        message_id=MESSAGE_ID, role="customer", created_at=ACCEPTED_AT, text=TEXT
    )
    assert page.messages[1].message_id == MESSAGE_ID_UPPER
    assert page.next_cursor == CURSOR
    assert_prepared(
        recorder.only,
        method="GET",
        target=f"{BASE_PATH}/messages?limit=25&cursor={CURSOR}".encode(),
    )


def test_a_long_cursor_is_prepared_without_any_length_policy() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))
    long_cursor = "é" * 4_000

    async def scenario() -> MessagePage:
        async with make_client(recorder) as client:
            return await client.list_messages(
                conversation_id=CONVERSATION_ID, cursor=long_cursor
            )

    page = run(scenario())
    assert page.next_cursor == CURSOR
    expected = (f"{BASE_PATH}/messages?cursor=" + "%C3%A9" * 4_000).encode()
    assert recorder.only.url.raw_path == expected


def test_an_upstream_url_ceiling_stays_bounded_and_undispatched() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))
    # The SDK adds no length policy of its own: this cursor is validated, encoded
    # and handed to the transport, which is where an upstream URL ceiling applies.
    huge_cursor = "é" * 50_000

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.list_messages(
                    conversation_id=CONVERSATION_ID, cursor=huge_cursor
                )
        return caught.value

    error = run(scenario())
    assert type(error) is ConversationsNetworkError
    assert error.code == "network_error"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.operation == "listMessages"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert "URL too long" not in str(error)
    assert recorder.count == 0


def test_a_mixed_surrogate_message_stays_compact_on_the_wire() -> None:
    recorder = Recorder(fixed(json_response(202, receipt_body())))
    text = "caf\u00e9 \U0001f600 \ud800"

    async def scenario() -> MessageReceipt:
        async with make_client(recorder) as client:
            return await client.send_message(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                text=text,
            )

    assert run(scenario()) == MessageReceipt(
        conversation_id=CONVERSATION_ID,
        client_message_id=CLIENT_MESSAGE_ID,
        message_id=MESSAGE_ID,
        accepted_at=ACCEPTED_AT,
        status="accepted",
    )
    body = recorder.only.content
    # Only the unpaired unit is escaped; the ordinary scalars stay compact UTF-8.
    assert body == (
        '{"clientMessageId":"'
        + CLIENT_MESSAGE_ID
        + '","text":"caf\u00e9 \U0001f600 \\ud800"}'
    ).encode("utf-8")
    assert b"\\u00e9" not in body


def test_submit_verification_posts_the_exact_proof_body() -> None:
    recorder = Recorder(fixed(json_response(200, {"outcome": "verified"})))

    async def scenario() -> VerificationResult:
        async with make_client(recorder) as client:
            return await client.submit_verification(
                conversation_id=CONVERSATION_ID,
                challenge_id=CHALLENGE_ID,
                submission_id=SUBMISSION_ID,
                code="482913",
            )

    assert run(scenario()) == VerificationResult(outcome="verified")
    assert_prepared(
        recorder.only,
        method="POST",
        target=f"{BASE_PATH}/verification".encode(),
        json_body=True,
        body=(
            b'{"challengeId":"c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",'
            b'"submissionId":"9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a",'
            b'"code":"482913"}'
        ),
    )


def test_retry_verification_posts_a_bodyless_h_and_s_retry() -> None:
    recorder = Recorder(fixed(json_response(200, {"outcome": "mismatched"})))

    async def scenario() -> VerificationResult:
        async with make_client(recorder) as client:
            return await client.retry_verification(
                conversation_id=CONVERSATION_ID,
                challenge_id=CHALLENGE_ID,
                submission_id=SUBMISSION_ID,
            )

    assert run(scenario()) == VerificationResult(outcome="mismatched")
    assert_prepared(
        recorder.only,
        method="POST",
        target=(
            f"{BASE_PATH}/verification/{CHALLENGE_ID}/submissions/{SUBMISSION_ID}/retry"
        ).encode(),
    )


def test_request_handoff_posts_the_empty_body() -> None:
    recorder = Recorder(fixed(json_response(200, {"status": "requested"})))

    async def scenario() -> HandoffResult:
        async with make_client(recorder) as client:
            return await client.request_handoff(conversation_id=CONVERSATION_ID)

    assert run(scenario()) == HandoffResult(status="requested")
    assert_prepared(
        recorder.only,
        method="POST",
        target=f"{BASE_PATH}/handoff".encode(),
        json_body=True,
        body=b"{}",
    )


# --------------------------------------------------------------------------- #
# Streaming bodies
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("operation", "status", "payload", "target", "json_body", "body", "key"),
    [
        ("start", 201, start_body(), b"/v1/conversations", True, b"{}", START_KEY),
        ("page", 200, page_body(), f"{BASE_PATH}/messages".encode(), False, None, None),
        (
            "retry",
            202,
            receipt_body(),
            f"{BASE_PATH}/messages/{CLIENT_MESSAGE_ID}/retry".encode(),
            False,
            None,
            None,
        ),
        (
            "handoff",
            200,
            {"status": "accepted"},
            f"{BASE_PATH}/handoff".encode(),
            True,
            b"{}",
            None,
        ),
    ],
)
def test_streamed_bodies_are_read_completely_and_the_stream_is_closed(
    operation: str,
    status: int,
    payload: object,
    target: bytes,
    json_body: bool,
    body: bytes | None,
    key: str | None,
) -> None:
    encoded = json.dumps(payload).encode()
    chunks = tuple(encoded[index : index + 7] for index in range(0, len(encoded), 7))
    response, closed = streamed_response(chunks, status=status)
    recorder = Recorder(fixed(response))

    async def scenario() -> object:
        async with make_client(recorder) as client:
            if operation == "start":
                return await client.start_conversation(idempotency_key=START_KEY)
            if operation == "page":
                return await client.list_messages(conversation_id=CONVERSATION_ID)
            if operation == "retry":
                return await client.retry_message(
                    conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
                )
            return await client.request_handoff(conversation_id=CONVERSATION_ID)

    result = run(scenario())
    assert result is not None
    assert closed["value"] is True
    assert recorder.responses[0].is_closed is True
    assert_prepared(
        recorder.only,
        method="GET" if operation == "page" else "POST",
        target=target,
        json_body=json_body,
        idempotency_key=key,
        body=body,
    )


def test_a_partial_body_never_yields_a_record() -> None:
    response, closed = streamed_response((b'{"conversationId":"8f14e45f',), status=201)
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.start_conversation(idempotency_key=START_KEY)

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    assert caught.value.code == "invalid_response"
    assert caught.value.commit_unknown is True
    assert closed["value"] is True


# --------------------------------------------------------------------------- #
# Query matrix
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("limit", "cursor", "suffix", "decoded"),
    [
        (None, None, b"", {}),
        (1, None, b"?limit=1", {"limit": "1"}),
        (
            7,
            "A +%2B/é",
            b"?limit=7&cursor=A%20%2B%252B%2F%C3%A9",
            {"limit": "7", "cursor": "A +%2B/é"},
        ),
        (
            None,
            "azAZ09-._~*😀\ufffd",
            b"?cursor=azAZ09-._~%2A%F0%9F%98%80%EF%BF%BD",
            {"cursor": "azAZ09-._~*😀\ufffd"},
        ),
    ],
)
def test_prepared_target_matches_the_literal_query_vector(
    limit: int | None, cursor: str | None, suffix: bytes, decoded: dict[str, str]
) -> None:
    recorder = Recorder(fixed(json_response(200, {"messages": [], "nextCursor": None})))

    async def scenario() -> MessagePage:
        options: dict[str, object] = {"conversation_id": CONVERSATION_ID}
        if limit is not None:
            options["limit"] = limit
        if cursor is not None:
            options["cursor"] = cursor
        async with make_client(recorder) as client:
            return await client.list_messages(**options)  # type: ignore[arg-type]

    assert run(scenario()) == MessagePage(messages=(), next_cursor=None)
    target = recorder.only.url.raw_path
    assert target == f"{BASE_PATH}/messages".encode() + suffix
    if suffix:
        supplied = {}
        for pair in target.split(b"?", 1)[1].split(b"&"):
            key, _, value = pair.partition(b"=")
            supplied[decode_bytes(key)] = decode_bytes(value)
        assert supplied == decoded
    else:
        assert b"?" not in target


def decode_bytes(encoded: bytes) -> str:
    """Strictly percent-decode one component once, independently of the SDK."""
    text = encoded.decode("ascii")
    raw = bytearray()
    index = 0
    while index < len(text):
        if text[index] == "%":
            raw.append(int(text[index + 1 : index + 3], 16))
            index += 3
        else:
            raw.extend(text[index].encode("utf-8"))
            index += 1
    return raw.decode("utf-8")


@pytest.mark.parametrize(
    "options",
    [
        {"limit": None},
        {"cursor": None},
        {"limit": False},
        {"cursor": ""},
        {"limit": 0},
        {"limit": 101},
        {"limit": 1.5},
        {"limit": "25"},
        {"cursor": "\ud800"},
        {"cursor": "\udfff"},
        {"limit": 7, "cursor": "\ud83d"},
    ],
)
def test_invalid_page_options_are_refused_before_dispatch(
    options: dict[str, object],
) -> None:
    recorder = Recorder()

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.list_messages(
                conversation_id=CONVERSATION_ID,
                **options,  # type: ignore[arg-type]
            )

    with pytest.raises(ConversationsInputError) as caught:
        run(scenario())
    assert caught.value.code == "invalid_input"
    assert caught.value.status == 0
    assert caught.value.commit_unknown is False
    assert recorder.count == 0


# --------------------------------------------------------------------------- #
# Trusted verdicts
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(("code", "status"), WIRE_CODE_STATUS)
def test_every_published_verdict_is_classified_for_a_read(code: str, status: int) -> None:
    recorder = Recorder(fixed(error_response(status, code)))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsError) as caught:
        run(scenario())
    error = caught.value
    assert type(error) is ConversationsError
    assert error.status == status
    assert error.code == code
    assert error.request_id == REQUEST_ID
    assert error.operation == "getConversation"
    assert error.commit_unknown is False
    assert error.retry_after_seconds is None
    assert str(status) in str(error)
    assert code in str(error)


@pytest.mark.parametrize(("code", "status"), WIRE_CODE_STATUS)
def test_only_a_temporarily_unavailable_write_leaves_the_commit_unknown(
    code: str, status: int
) -> None:
    recorder = Recorder(fixed(error_response(status, code)))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.request_handoff(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == code
    assert error.operation == "requestHandoff"
    assert error.commit_unknown is (code == "temporarily_unavailable")


def test_a_bodyless_retry_is_ambiguous_only_for_a_temporary_outage() -> None:
    ambiguous = Recorder(fixed(error_response(503, "temporarily_unavailable")))
    settled = Recorder(fixed(error_response(409, "intake_not_committed")))

    async def scenario(recorder: Recorder) -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.retry_message(
                    conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
                )
        return caught.value

    first = run(scenario(ambiguous))
    assert (first.code, first.commit_unknown) == ("temporarily_unavailable", True)
    assert first.request_id == REQUEST_ID
    second = run(scenario(settled))
    assert (second.code, second.commit_unknown) == ("intake_not_committed", False)
    assert_prepared(
        ambiguous.only,
        method="POST",
        target=f"{BASE_PATH}/messages/{CLIENT_MESSAGE_ID}/retry".encode(),
    )


@pytest.mark.parametrize(
    ("response_value", "seconds"),
    [
        ("0", 0),
        ("30", 30),
        ("9007199254740991", 9007199254740991),
        ("9007199254740992", None),
        ("-1", None),
        ("+30", None),
        ("1.5", None),
        ("", None),
        ("Wed, 21 Oct 2015 07:28:00 GMT", None),
    ],
)
@pytest.mark.parametrize(
    ("code", "status"), [("rate_limited", 429), ("temporarily_unavailable", 503)]
)
def test_retry_seconds_are_read_only_for_the_two_retry_codes(
    code: str, status: int, response_value: str, seconds: int | None
) -> None:
    recorder = Recorder(
        fixed(error_response(status, code, headers={"retry-after": response_value}))
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsError) as caught:
        run(scenario())
    assert caught.value.retry_after_seconds == seconds
    assert caught.value.code == code


def test_a_missing_or_duplicated_retry_header_keeps_the_verdict() -> None:
    missing = Recorder(fixed(error_response(429, "rate_limited")))
    duplicated = Recorder(
        fixed(
            httpx.Response(
                429,
                content=json.dumps(
                    {"error": {"code": "rate_limited", "requestId": REQUEST_ID}}
                ).encode(),
                headers=[
                    ("content-type", "application/json"),
                    ("x-request-id", REQUEST_ID),
                    ("retry-after", "30"),
                    ("retry-after", "30"),
                ],
            )
        )
    )

    async def scenario(recorder: Recorder) -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    for recorder in (missing, duplicated):
        error = run(scenario(recorder))
        assert error.code == "rate_limited"
        assert error.status == 429
        assert error.retry_after_seconds is None


def test_a_retry_header_on_a_non_retry_code_is_ignored() -> None:
    recorder = Recorder(
        fixed(error_response(409, "turn_pending", headers={"retry-after": "30"}))
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.send_message(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                text=TEXT,
            )

    with pytest.raises(ConversationsError) as caught:
        run(scenario())
    assert caught.value.code == "turn_pending"
    assert caught.value.retry_after_seconds is None


def test_an_oversized_retry_header_keeps_the_trusted_verdict() -> None:
    recorder = Recorder(
        fixed(
            error_response(
                503,
                "temporarily_unavailable",
                headers={"retry-after": "9" * 5_000},
            )
        )
    )

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.retry_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                )
        return caught.value

    error = run(scenario())
    assert error.code == "temporarily_unavailable"
    assert error.status == 503
    assert error.operation == "retryMessage"
    # An unusable delay is dropped; the verdict and its ambiguity are kept.
    assert error.retry_after_seconds is None
    assert error.commit_unknown is True
    assert error.request_id == REQUEST_ID
    assert recorder.count == 1


# --------------------------------------------------------------------------- #
# Untrusted failures
# --------------------------------------------------------------------------- #


def untrusted_cases() -> list[tuple[str, httpx.Response]]:
    envelope = {"error": {"code": "not_found", "requestId": REQUEST_ID}}
    return [
        ("wrong status for code", error_response(409, "not_found")),
        (
            "extra key in the envelope",
            json_response(404, {**envelope, "detail": "synthetic"}),
        ),
        (
            "extra key in the error body",
            json_response(404, {"error": {**envelope["error"], "detail": "synthetic"}}),
        ),
        ("unpublished code", error_response(404, "some_future_code")),
        ("missing code", json_response(404, {"error": {"requestId": REQUEST_ID}})),
        ("missing requestId", json_response(404, {"error": {"code": "not_found"}})),
        ("empty code", error_response(404, "")),
        (
            "non-uuid body request id",
            error_response(404, "not_found", request_id="not-a-uuid"),
        ),
        (
            "missing header",
            httpx.Response(
                404,
                content=json.dumps(envelope).encode(),
                headers={"content-type": "application/json"},
            ),
        ),
        (
            "header mismatch",
            error_response(404, "not_found", header_request_id=OTHER_REQUEST_ID),
        ),
        (
            "invalid header",
            error_response(404, "not_found", header_request_id="not-a-uuid"),
        ),
        ("non-json body", raw_response(404, b"<html>not found</html>")),
        (
            "duplicated envelope member",
            raw_response(
                404,
                b'{"error":{"code":"not_found","code":"not_found",'
                b'"requestId":"' + REQUEST_ID.encode("ascii") + b'"}}',
            ),
        ),
        (
            "non-json constant",
            raw_response(404, b'{"error":{"code":"not_found","requestId":NaN}}'),
        ),
        (
            "invalid utf-8 body",
            raw_response(404, b'{"error":{"code":"not_found","requestId":"\xff"}}'),
        ),
        (
            "untrusted retry delay",
            error_response(
                429,
                "rate_limited",
                header_request_id=OTHER_REQUEST_ID,
                headers={"retry-after": "30"},
            ),
        ),
        ("empty body", raw_response(404, b"")),
        ("json array", json_response(404, [])),
        ("json scalar", json_response(404, "not_found")),
    ]


@pytest.mark.parametrize(
    ("label", "response"), untrusted_cases(), ids=[label for label, _ in untrusted_cases()]
)
def test_an_answer_outside_the_error_contract_is_not_a_verdict(
    label: str, response: httpx.Response
) -> None:
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "invalid_response"
    assert error.status == response.status_code
    assert error.operation == "getConversation"
    assert error.commit_unknown is False
    assert error.retry_after_seconds is None
    # An untrusted answer keeps no request ID, so no server text can reach the error.
    assert error.request_id is None


def test_a_failure_body_never_leaks_into_the_error() -> None:
    secret = "synthetic-failure-payload-that-must-not-be-kept"
    recorder = Recorder(
        fixed(raw_response(400, json.dumps({"error": secret}).encode()))
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.send_message(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                text=TEXT,
            )

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    error = caught.value
    assert error.commit_unknown is True
    for part in (str(error), repr(error), *[str(arg) for arg in error.args]):
        assert secret not in part
        assert TEXT not in part
        assert TOKEN not in part
        assert SUBJECT not in part
    assert error.__cause__ is None
    assert error.__context__ is None


# --------------------------------------------------------------------------- #
# Success shapes
# --------------------------------------------------------------------------- #


def test_an_unexpected_success_status_is_not_a_result() -> None:
    recorder = Recorder(fixed(json_response(200, receipt_body())))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.send_message(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                text=TEXT,
            )

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    error = caught.value
    assert error.status == 200
    assert error.request_id == REQUEST_ID
    assert error.code == "invalid_response"
    assert error.commit_unknown is True
    assert error.operation == "sendMessage"


@pytest.mark.parametrize(
    ("operation", "status", "body"),
    [
        ("start", 201, b"not json"),
        ("start", 201, b""),
        ("start", 201, b"[]"),
        ("start", 201, b'{"conversationId":"8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31"}'),
        (
            "start",
            201,
            b'{"conversationId":"8F14E45F-CEEA-4E3D-A0F2-6B1F2F0A9C31",'
            b'"createdAt":"2025-01-15T09:30:00.000Z"}',
        ),
        (
            "start",
            201,
            b'{"conversationId":"8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31",'
            b'"createdAt":"2025-01-15T09:30:00Z"}',
        ),
        ("page", 200, b'{"messages":[],"nextCursor":""}'),
        ("page", 200, b'{"messages":[],"nextCursor":7}'),
        ("page", 200, b'{"messages":{}}'),
        ("handoff", 200, b'{"status":"pending"}'),
        ("verification", 200, b'{"outcome":"maybe"}'),
        ("receipt", 202, b'{"status":"accepted"}'),
    ],
)
def test_a_success_body_outside_the_contract_is_invalid_response(
    operation: str, status: int, body: bytes
) -> None:
    recorder = Recorder(fixed(raw_response(status, body)))

    async def scenario() -> object:
        async with make_client(recorder) as client:
            if operation == "start":
                return await client.start_conversation(idempotency_key=START_KEY)
            if operation == "page":
                return await client.list_messages(conversation_id=CONVERSATION_ID)
            if operation == "handoff":
                return await client.request_handoff(conversation_id=CONVERSATION_ID)
            if operation == "verification":
                return await client.retry_verification(
                    conversation_id=CONVERSATION_ID,
                    challenge_id=CHALLENGE_ID,
                    submission_id=SUBMISSION_ID,
                )
            return await client.retry_message(
                conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
            )

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "invalid_response"
    assert error.status == status
    assert error.request_id == REQUEST_ID


def test_a_malformed_success_drops_an_invalid_request_id_header() -> None:
    recorder = Recorder(
        fixed(raw_response(201, b"not json", {"x-request-id": "not-a-uuid"}))
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.start_conversation(idempotency_key=START_KEY)

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    assert caught.value.request_id is None
    assert caught.value.status == 201


def test_additive_success_fields_are_accepted_and_not_projected() -> None:
    recorder = Recorder(
        fixed(json_response(201, {**start_body(), "partnerTrace": "synthetic"})),
        fixed(json_response(202, {**receipt_body(), "deliveryHint": "synthetic"})),
        fixed(
            json_response(
                200,
                {
                    **state_body(),
                    "approvedAddition": True,
                    "challenge": {
                        "challengeId": CHALLENGE_ID,
                        "expiresAt": EXPIRES_AT,
                        "providerHandle": "synthetic",
                    },
                },
            )
        ),
        fixed(
            json_response(
                200,
                {
                    "messages": [
                        {
                            "messageId": MESSAGE_ID,
                            "role": "assistant",
                            "createdAt": ACCEPTED_AT,
                            "text": "",
                            "additions": 1,
                        }
                    ],
                    "nextCursor": None,
                    "pageHint": 2,
                },
            )
        ),
        fixed(json_response(200, {"outcome": "expired", "confidence": 1})),
        fixed(json_response(200, {"status": "completed", "operatorName": "synthetic"})),
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            assert await client.start_conversation(idempotency_key=START_KEY) == (
                ConversationStart(conversation_id=CONVERSATION_ID, created_at=CREATED_AT)
            )
            assert await client.retry_message(
                conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
            ) == MessageReceipt(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                message_id=MESSAGE_ID,
                accepted_at=ACCEPTED_AT,
                status="accepted",
            )
            state = await client.get_conversation(conversation_id=CONVERSATION_ID)
            assert state == ConversationState(
                conversation_id=CONVERSATION_ID,
                created_at=CREATED_AT,
                access="empty",
                verification_state="answerable",
                challenge=Challenge(challenge_id=CHALLENGE_ID, expires_at=EXPIRES_AT),
                retry_submission_id=SUBMISSION_ID,
                handoff=None,
            )
            page = await client.list_messages(conversation_id=CONVERSATION_ID)
            assert page == MessagePage(
                messages=(
                    ConversationMessage(
                        message_id=MESSAGE_ID,
                        role="assistant",
                        created_at=ACCEPTED_AT,
                        text="",
                    ),
                ),
                next_cursor=None,
            )
            assert await client.retry_verification(
                conversation_id=CONVERSATION_ID,
                challenge_id=CHALLENGE_ID,
                submission_id=SUBMISSION_ID,
            ) == VerificationResult(outcome="expired")
            assert await client.request_handoff(
                conversation_id=CONVERSATION_ID
            ) == HandoffResult(status="completed")

    run(scenario())
    assert recorder.count == 6


# --------------------------------------------------------------------------- #
# Absolute deadline
# --------------------------------------------------------------------------- #


def test_an_expired_budget_is_refused_before_dispatch() -> None:
    recorder = Recorder()
    clock = ScriptedClock(100.0, 200.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.start_conversation(idempotency_key=START_KEY)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "aborted"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.operation == "startConversation"
    assert error.request_id is None
    assert recorder.count == 0


def test_a_body_that_outlives_the_budget_aborts_and_closes_the_stream() -> None:
    response, closed = streamed_response((b'{"conversationId":',), status=201, stall=5.0)
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder, timeout=0.02) as client:
            await client.start_conversation(idempotency_key=START_KEY)

    started = time.monotonic()
    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    elapsed = time.monotonic() - started
    assert elapsed < 2.0
    error = caught.value
    assert error.code == "aborted"
    assert error.commit_unknown is True
    assert error.operation == "startConversation"
    assert recorder.count == 1
    assert closed["value"] is True
    assert response.is_closed is True


def test_a_read_that_outlives_the_budget_has_no_commit_boundary() -> None:
    response, closed = streamed_response((b'{"messages":',), status=200, stall=5.0)
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder, timeout=0.02) as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    assert caught.value.commit_unknown is False
    assert caught.value.operation == "listMessages"
    assert closed["value"] is True


def test_a_success_observed_after_the_budget_is_not_returned() -> None:
    recorder = Recorder(fixed(json_response(201, start_body())))
    clock = ScriptedClock(0.0, 1.0, 100.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.start_conversation(idempotency_key=START_KEY)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "aborted"
    assert error.commit_unknown is True
    assert recorder.count == 1


def test_a_read_observed_after_the_budget_is_also_not_returned() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))
    clock = ScriptedClock(0.0, 1.0, 100.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    assert caught.value.commit_unknown is False


def test_a_result_that_completes_only_during_projection_is_not_returned() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))
    # 0.0 start, 1.0 before dispatch, 2.0 close, 3.0 before projection, then past
    # the 30 second budget only once the projection has run.
    clock = ScriptedClock(0.0, 1.0, 2.0, 3.0, 100.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "aborted"
    assert error.operation == "listMessages"
    assert error.commit_unknown is False
    assert recorder.count == 1


def test_a_trusted_verdict_observed_after_the_budget_is_not_returned() -> None:
    recorder = Recorder(fixed(error_response(404, "not_found")))
    clock = ScriptedClock(0.0, 1.0, 2.0, 100.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    assert caught.value.code == "aborted"
    assert caught.value.operation == "getConversation"
    assert recorder.count == 1


def test_a_failure_verdict_classified_after_the_budget_is_not_returned() -> None:
    recorder = Recorder(fixed(error_response(404, "not_found")))
    # 0.0 start, 1.0 before dispatch, 2.0 close, 3.0 before classification, then
    # past the 30 second budget only once the verdict has been classified.
    clock = ScriptedClock(0.0, 1.0, 2.0, 3.0, 100.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "aborted"
    assert error.operation == "getConversation"
    assert error.commit_unknown is False
    assert recorder.count == 1


def test_a_success_answer_classified_after_the_budget_is_not_returned() -> None:
    recorder = Recorder(fixed(raw_response(200, b'{"messages": [')))
    # The same boundaries, but the answer is classified invalid rather than valid.
    clock = ScriptedClock(0.0, 1.0, 2.0, 3.0, 100.0)

    async def scenario() -> None:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsAbortError) as caught:
        run(scenario())
    error = caught.value
    assert error.code == "aborted"
    assert error.operation == "listMessages"
    assert error.commit_unknown is False
    assert recorder.count == 1


def _transport_timeout(request: httpx.Request, index: int) -> httpx.Response:
    """One transport step that raises its own ``TimeoutError`` without expiring."""
    raise TimeoutError("synthetic transport timeout")


def test_a_transport_timeout_inside_the_budget_is_a_network_failure() -> None:
    recorder = Recorder(_transport_timeout)
    clock = ScriptedClock(0.0, 1.0, 2.0)

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.start_conversation(idempotency_key=START_KEY)
        return caught.value

    error = run(scenario())
    assert error.code == "network_error"
    assert error.status == 0
    assert error.commit_unknown is True
    assert error.operation == "startConversation"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert recorder.count == 1


def test_the_same_timeout_error_after_the_budget_is_spent_is_an_abort() -> None:
    recorder = Recorder(_transport_timeout)
    clock = ScriptedClock(0.0, 1.0, 100.0)

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            with pytest.raises(ConversationsAbortError) as caught:
                await client.start_conversation(idempotency_key=START_KEY)
        return caught.value

    error = run(scenario())
    assert error.code == "aborted"
    assert error.commit_unknown is True
    assert error.operation == "startConversation"
    assert recorder.count == 1


# --------------------------------------------------------------------------- #
# Stream cleanup
# --------------------------------------------------------------------------- #


class _UnreadableUncloseable(httpx.AsyncByteStream):
    """A stream that fails on read and again when it is closed."""

    async def __aiter__(self) -> object:
        raise httpx.ReadError("stream reset")
        yield b""  # pragma: no cover

    async def aclose(self) -> None:
        raise httpx.ReadError("synthetic close failure")


def test_an_interrupted_read_whose_stream_cannot_be_closed_is_a_network_failure() -> None:
    recorder = Recorder(fixed(httpx.Response(200, stream=_UnreadableUncloseable())))

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.code == "network_error"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.operation == "listMessages"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert recorder.count == 1


def test_a_redirect_stream_that_cannot_be_closed_is_still_a_bounded_failure() -> None:
    response = uncloseable_response(
        b"", status=302, headers={"location": "https://synthetic.invalid/x"}
    )
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.request_handoff(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.status == 0
    assert error.code == "network_error"
    assert error.commit_unknown is True
    assert error.operation == "requestHandoff"
    assert "synthetic.invalid" not in str(error)
    assert "synthetic.invalid" not in repr(error)
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_stalled_close_on_a_refused_post_redirect_is_an_abort() -> None:
    """The SDK's own deadline covers cleanup, so expiry outranks the redirect.

    This is the review's reproduction: a POST refused with 307 whose stream close
    then spends the whole remaining budget. The client's own timeout wins and the
    write keeps its ambiguous boundary; the refused destination is never visited.
    """
    response = uncloseable_response(
        b"", status=307, headers={"location": "https://synthetic.invalid/x"}, stall=True
    )
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=0.1) as client:
            with pytest.raises(ConversationsAbortError) as caught:
                await client.request_handoff(conversation_id=CONVERSATION_ID)
        return caught.value

    started = time.monotonic()
    error = run(scenario())
    elapsed = time.monotonic() - started
    assert elapsed < 2.0, "cleanup must not wait for a stalled close"
    assert error.code == "aborted"
    assert error.status == 0
    assert error.commit_unknown is True
    assert error.operation == "requestHandoff"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert "synthetic.invalid" not in str(error)
    assert "synthetic.invalid" not in repr(error)
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_stalled_close_on_a_refused_get_redirect_is_an_abort_without_a_commit() -> None:
    response = uncloseable_response(
        b"", status=302, headers={"location": "https://synthetic.invalid/x"}, stall=True
    )
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=0.1) as client:
            with pytest.raises(ConversationsAbortError) as caught:
                await client.get_conversation(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.code == "aborted"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.operation == "getConversation"
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_close_fault_that_races_the_deadline_is_an_abort() -> None:
    """A close failure just past the deadline reports the timeout, not the close."""
    response = uncloseable_response(
        b'{"messages": [], "nextCursor": null}', status=200, pause=0.3
    )
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=0.1) as client:
            with pytest.raises(ConversationsAbortError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    started = time.monotonic()
    error = run(scenario())
    elapsed = time.monotonic() - started
    assert elapsed < 2.0
    assert error.code == "aborted"
    assert error.commit_unknown is False
    assert error.operation == "listMessages"
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_complete_answer_survives_an_ordinary_close_fault() -> None:
    """Every byte arrived and validated: an ordinary close fault keeps the page.

    HTTPX closes the stream itself once the body is exhausted, so this fault is
    raised by that trailing close and not by a read. The decoded body is complete,
    the deadline still holds, and the caller gets the validated record.
    """
    payload = json.dumps(page_body()).encode("utf-8")
    response = uncloseable_response(payload, status=200)
    recorder = Recorder(fixed(response))

    async def scenario() -> object:
        async with make_client(recorder, timeout=30) as client:
            return await client.list_messages(conversation_id=CONVERSATION_ID)

    page = run(scenario())
    assert isinstance(page, MessagePage)
    assert len(page.messages) == 2
    assert page.next_cursor == CURSOR
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_trusted_temporary_unavailability_verdict_survives_a_close_fault() -> None:
    """A trusted 503 keeps its ambiguity, with or without an ordinary close fault."""
    body = json.dumps(envelope("temporarily_unavailable")).encode("utf-8")
    response = uncloseable_response(body, status=503)
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                    text=TEXT,
                )
        return caught.value

    error = run(scenario())
    assert error.status == 503
    assert error.code == "temporarily_unavailable"
    assert error.commit_unknown is True
    assert error.request_id == REQUEST_ID
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_complete_but_invalid_body_with_a_close_fault_is_an_invalid_response() -> None:
    response = uncloseable_response(b'{"messages": [', status=200)
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30) as client:
            with pytest.raises(ConversationsResponseError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.status == 200
    assert error.code == "invalid_response"
    assert error.commit_unknown is False
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_read_fault_after_a_partial_body_is_a_network_failure() -> None:
    """A fault while the response is still open is a read fault, not a close fault."""
    response = broken_stream_response(b'{"messages": [', status=200)
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.code == "network_error"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.__context__ is None
    assert error.__cause__ is None
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_streamed_body_is_still_decoded_before_it_is_validated() -> None:
    """The streamed read keeps HTTPX's decoding, exactly as ``aread`` would."""
    import gzip

    payload = gzip.compress(json.dumps(page_body()).encode("utf-8"))
    response, closed = streamed_response(
        (payload,), status=200, headers={"content-encoding": "gzip"}
    )
    recorder = Recorder(fixed(response))

    async def scenario() -> object:
        async with make_client(recorder, timeout=30) as client:
            return await client.list_messages(conversation_id=CONVERSATION_ID)

    page = run(scenario())
    assert isinstance(page, MessagePage)
    assert [message.message_id for message in page.messages] == [
        MESSAGE_ID,
        MESSAGE_ID_UPPER,
    ]
    assert closed["value"] is True
    assert recorder.count == 1


def test_a_compressed_body_survives_a_close_fault_before_the_decoder_flush() -> None:
    """HTTPX closes the raw stream before the decoder flushes; the page survives.

    The body arrives in two raw chunks and the stream then fails to close, so the
    fault lands exactly between the last chunk and the decoder and chunker flush.
    A completely read, validated answer keeps its record.
    """
    import gzip

    payload = gzip.compress(json.dumps(page_body()).encode("utf-8"))
    response = compressed_close_fault_response(payload, split=len(payload) - 4)
    recorder = Recorder(fixed(response))

    async def scenario() -> object:
        async with make_client(recorder, timeout=30) as client:
            return await client.list_messages(conversation_id=CONVERSATION_ID)

    page = run(scenario())
    assert isinstance(page, MessagePage)
    assert len(page.messages) == 2
    assert page.next_cursor == CURSOR
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_decode_fault_before_a_close_fault_is_a_read_failure() -> None:
    """A body that is not the encoding it claims stays a read failure.

    The bytes arrive in two chunks and the stream then fails to close, so a close
    disposition exists for the same attempt. It must not turn the decoder's own
    error into a usable, if invalid, body.
    """
    payload = json.dumps(page_body()).encode("utf-8")
    response = compressed_close_fault_response(payload, split=4)
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.code == "network_error"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.__context__ is None
    assert error.__cause__ is None
    assert close_attempted(response) is True
    assert recorder.count == 1


def test_a_preclosed_unread_stream_is_never_a_completed_response() -> None:
    """A stream that is already closed is a read failure, not an empty answer."""
    response = preclosed_response(json.dumps(page_body()).encode("utf-8"))
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.code == "network_error"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.operation == "listMessages"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert close_attempted(response) is False
    assert recorder.count == 1


def test_a_close_that_exhausts_the_budget_aborts_even_after_a_valid_read() -> None:
    """The remaining time is checked after cleanup, before the record is returned."""
    recorder = Recorder(fixed(json_response(200, page_body())))
    # 0.0 start, 1.0 before dispatch, 100.0 in the close, then past the budget.
    clock = ScriptedClock(0.0, 1.0, 100.0)

    async def scenario() -> ConversationsError:
        async with make_client(recorder, timeout=30, _clock=clock) as client:
            with pytest.raises(ConversationsAbortError) as caught:
                await client.list_messages(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.code == "aborted"
    assert error.status == 0
    assert error.commit_unknown is False
    assert error.operation == "listMessages"
    assert recorder.count == 1


def test_cancellation_while_the_stream_is_being_closed_still_propagates() -> None:
    response = uncloseable_response(
        b"", status=302, headers={"location": "https://synthetic.invalid/x"}, stall=True
    )
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder, timeout=60) as client:
            task = asyncio.ensure_future(
                client.get_conversation(conversation_id=CONVERSATION_ID)
            )
            for _ in range(4):
                await asyncio.sleep(0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    run(scenario())
    assert recorder.count == 1
    assert close_attempted(response) is True


# --------------------------------------------------------------------------- #
# Cancellation
# --------------------------------------------------------------------------- #


def test_task_cancellation_propagates_after_cleanup_and_is_never_retried() -> None:
    response, closed = streamed_response((b'{"conversationId":',), status=201, stall=5.0)
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder, timeout=60) as client:
            task = asyncio.ensure_future(
                client.start_conversation(idempotency_key=START_KEY)
            )
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    run(scenario())
    assert recorder.count == 1
    assert closed["value"] is True
    assert response.is_closed is True


def test_cancellation_is_not_converted_into_a_typed_failure() -> None:
    response, _ = streamed_response((b"{}",), status=200, stall=5.0)
    recorder = Recorder(fixed(response))

    async def scenario() -> None:
        async with make_client(recorder, timeout=60) as client:
            task = asyncio.ensure_future(
                client.list_messages(conversation_id=CONVERSATION_ID)
            )
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                return
            raise AssertionError("cancellation must propagate")

    run(scenario())
    assert recorder.count == 1


# --------------------------------------------------------------------------- #
# Transport failures and redirect refusal
# --------------------------------------------------------------------------- #


def test_a_refused_connection_is_a_network_failure() -> None:
    def explode(request: httpx.Request, index: int) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    read = Recorder(explode)
    write = Recorder(explode)

    async def scenario(recorder: Recorder) -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                if recorder is read:
                    await client.get_conversation(conversation_id=CONVERSATION_ID)
                else:
                    await client.start_conversation(idempotency_key=START_KEY)
        return caught.value

    read_error = run(scenario(read))
    assert read_error.code == "network_error"
    assert read_error.status == 0
    assert read_error.commit_unknown is False
    assert read_error.operation == "getConversation"
    assert read_error.__cause__ is None
    assert read_error.__context__ is None

    write_error = run(scenario(write))
    assert write_error.commit_unknown is True
    assert write_error.operation == "startConversation"
    assert read.count == 1
    assert write.count == 1


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_a_redirect_is_refused_as_a_transport_failure(status: int) -> None:
    recorder = Recorder(
        fixed(httpx.Response(status, headers={"location": "https://evil.example/x"}))
    )

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.request_handoff(conversation_id=CONVERSATION_ID)
        return caught.value

    error = run(scenario())
    assert error.status == 0
    assert error.code == "network_error"
    assert error.commit_unknown is True
    assert "evil.example" not in str(error)
    assert "evil.example" not in repr(error)
    assert recorder.count == 1


def test_a_non_redirect_3xx_is_an_invalid_response() -> None:
    recorder = Recorder(fixed(httpx.Response(304, headers={"x-request-id": REQUEST_ID})))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsResponseError) as caught:
        run(scenario())
    assert caught.value.status == 304
    assert caught.value.request_id is None


def test_a_failed_body_read_is_a_transport_failure() -> None:
    async def broken() -> object:
        raise httpx.ReadError("stream reset")
        yield b""  # pragma: no cover

    recorder = Recorder(fixed(httpx.Response(200, content=broken())))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsNetworkError) as caught:
        run(scenario())
    assert caught.value.code == "network_error"
    assert caught.value.commit_unknown is False
    assert caught.value.__context__ is None


# --------------------------------------------------------------------------- #
# Isolation, configuration and context
# --------------------------------------------------------------------------- #


def test_set_cookie_is_never_stored_or_sent_again() -> None:
    recorder = Recorder(
        *sequence(
            json_response(200, page_body(), {"set-cookie": "sid=synthetic; Path=/"}),
            json_response(200, page_body()),
        )
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)
            await client.list_messages(conversation_id=CONVERSATION_ID)

    run(scenario())
    assert recorder.count == 2
    for request in recorder.requests:
        assert request.headers.get_list("cookie") == []


def test_concurrent_calls_do_not_share_cookies_or_state() -> None:
    def respond(request: httpx.Request, index: int) -> httpx.Response:
        return json_response(
            200, page_body(), {"set-cookie": f"sid=synthetic{index}; Path=/"}
        )

    recorder = Recorder(respond)

    async def scenario() -> None:
        async with make_client(recorder) as client:
            await asyncio.gather(
                client.list_messages(conversation_id=CONVERSATION_ID),
                client.list_messages(conversation_id=CONVERSATION_ID, limit=2),
                client.list_messages(conversation_id=CONVERSATION_ID, cursor=CURSOR),
            )

    run(scenario())
    assert recorder.count == 3
    targets = {request.url.raw_path for request in recorder.requests}
    assert targets == {
        f"{BASE_PATH}/messages".encode(),
        f"{BASE_PATH}/messages?limit=2".encode(),
        f"{BASE_PATH}/messages?cursor={CURSOR}".encode(),
    }
    for request in recorder.requests:
        assert request.headers.get_list("cookie") == []


def test_calls_outside_the_entered_context_are_refused() -> None:
    recorder = Recorder()

    async def scenario() -> None:
        client = make_client(recorder)
        await client.get_conversation(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsInputError) as caught:
        run(scenario())
    assert caught.value.code == "invalid_input"
    assert caught.value.operation == "getConversation"
    assert recorder.count == 0


def test_the_client_is_closed_after_the_session_and_cannot_be_reused() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))

    async def scenario() -> None:
        client = make_client(recorder)
        async with client:
            await client.list_messages(conversation_id=CONVERSATION_ID)
        await client.list_messages(conversation_id=CONVERSATION_ID)

    with pytest.raises(ConversationsInputError):
        run(scenario())
    assert recorder.count == 1


def test_a_session_can_be_reopened_but_not_entered_twice() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))

    async def scenario() -> None:
        client = make_client(recorder)
        async with client:
            with pytest.raises(ConversationsInputError):
                async with client:
                    pass  # pragma: no cover

    run(scenario())


def test_the_transport_is_closed_on_exception_and_on_cancellation() -> None:
    closed: dict[str, int] = {"count": 0}

    class CountingTransport(httpx.AsyncBaseTransport):
        def __init__(self, inner: httpx.MockTransport) -> None:
            self.inner = inner

        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            return await self.inner.handle_async_request(request)

        async def aclose(self) -> None:
            closed["count"] += 1

    recorder = Recorder(fixed(json_response(200, page_body())))
    transport = CountingTransport(recorder.transport)

    async def scenario() -> None:
        client = make_client(recorder, _transport=transport)
        with pytest.raises(ConversationsInputError):
            async with client:
                await client.get_conversation(conversation_id="not-a-uuid")
        task = asyncio.ensure_future(client.__aenter__())
        await task
        pending = asyncio.ensure_future(
            client.list_messages(conversation_id=CONVERSATION_ID)
        )
        await asyncio.sleep(0)
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        await client.__aexit__(None, None, None)

    run(scenario())
    assert closed["count"] == 2


def test_positional_missing_and_unknown_arguments_are_rejected_locally() -> None:
    recorder = Recorder()

    async def scenario() -> None:
        async with make_client(recorder) as client:
            for call in (
                lambda: client.start_conversation(START_KEY),  # type: ignore[call-arg]
                lambda: client.start_conversation(),  # type: ignore[call-arg]
                lambda: client.get_conversation(
                    conversation_id=CONVERSATION_ID, limit=5  # type: ignore[call-arg]
                ),
                lambda: client.start_conversation(
                    idempotency_key=START_KEY, text=TEXT  # type: ignore[call-arg]
                ),
                lambda: client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                ),  # type: ignore[call-arg]
                lambda: client.request_handoff(),  # type: ignore[call-arg]
                lambda: client.list_messages({}),  # type: ignore[call-arg]
            ):
                with pytest.raises(TypeError):
                    call()

    run(scenario())
    assert recorder.count == 0


def test_the_subject_is_immutable_for_the_life_of_one_client() -> None:
    recorder = Recorder()

    async def scenario() -> tuple[str, str]:
        async with make_client(recorder) as client:
            return client.subject, SUBJECT

    assert run(scenario()) == (SUBJECT, SUBJECT)
    with pytest.raises(AttributeError):
        make_client(recorder).subject = "other-alias_9f3c2a"  # type: ignore[misc]


@pytest.mark.parametrize(
    "overrides",
    [
        {"base_url": "http://partner.example"},
        {"base_url": "https://partner.example/v1"},
        {"base_url": "https://user:secret@partner.example"},
        {"base_url": "not-an-origin"},
        {"token": "tkc_short.secret"},
        {"token": f"tkc_{CONVERSATION_ID}.{'A' * 43}="},
        {"subject": "too-short"},
        {"subject": "partner alias with spaces"},
        {"timeout": 0},
        {"timeout": -1},
        {"timeout": True},
        {"timeout": float("inf")},
        {"timeout": "30"},
        {"timeout": 10**400},
        {"base_url": "https://127.1"},
        {"base_url": "https://partner.example:"},
    ],
)
def test_configuration_is_validated_in_the_constructor(overrides: dict[str, object]) -> None:
    recorder = Recorder()
    with pytest.raises(ConversationsInputError):
        make_client(recorder, **overrides)
    assert recorder.count == 0


def test_a_cleartext_loopback_fixture_origin_is_the_only_exception() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))

    async def scenario() -> None:
        async with make_client(recorder, base_url="http://127.0.0.1:8080") as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    run(scenario())
    request = recorder.only
    assert f"{request.url.scheme}://{request.url.host}:{request.url.port}" == (
        "http://127.0.0.1:8080"
    )
    assert request.url.raw_path == f"{BASE_PATH}/messages".encode()


def test_the_canonical_origin_is_used_for_every_request() -> None:
    recorder = Recorder(fixed(json_response(200, page_body())))

    async def scenario() -> None:
        async with make_client(recorder, base_url="HTTPS://Partner.Example:443/") as client:
            await client.list_messages(conversation_id=CONVERSATION_ID)

    run(scenario())
    assert recorder.only.url.raw_path == f"{BASE_PATH}/messages".encode()
    assert str(recorder.only.url).startswith(f"{BASE_URL}/v1/conversations")
    assert "Partner.Example" not in str(recorder.only.url)


AMBIENT_NETWORK_ENVIRONMENT = (
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "NETRC",
    "netrc",
)


def test_the_default_transport_sends_one_request_to_the_loopback_fixture(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in AMBIENT_NETWORK_ENVIRONMENT:
        monkeypatch.setenv(name, "http://synthetic-proxy.invalid:3128")
    # A path that does not exist, so nothing can be read even if it were consulted.
    monkeypatch.setenv("NETRC", "/nonexistent/synthetic-netrc")

    heads: list[bytes] = []
    ports: list[int] = []

    async def handle(
        reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        raw = b""
        while b"\r\n\r\n" not in raw:
            chunk = await reader.read(4096)
            if not chunk:
                break
            raw += chunk
        head, _, _body = raw.partition(b"\r\n\r\n")
        heads.append(head)
        body = json.dumps(start_body()).encode("utf-8")
        writer.write(
            b"HTTP/1.1 201 Created\r\n"
            b"Content-Type: application/json\r\n"
            b"X-Request-Id: "
            + REQUEST_ID.encode("ascii")
            + b"\r\nContent-Length: "
            + str(len(body)).encode("ascii")
            + b"\r\nConnection: close\r\n\r\n"
            + body
        )
        await writer.drain()
        writer.close()

    async def scenario() -> ConversationStart:
        server = await asyncio.start_server(handle, "127.0.0.1", 0)
        sockets = server.sockets or ()
        ports.append(sockets[0].getsockname()[1])
        try:
            async with ConversationsClient(
                base_url=f"http://127.0.0.1:{ports[0]}",
                token=TOKEN,
                subject=SUBJECT,
            ) as client:
                return await client.start_conversation(idempotency_key=START_KEY)
        finally:
            server.close()
            await server.wait_closed()

    started = run(scenario())
    assert started == ConversationStart(
        conversation_id=CONVERSATION_ID, created_at=CREATED_AT
    )
    # Exactly one send reached the fixture, and no proxy or netrc hop did.
    assert len(heads) == 1
    lines = heads[0].split(b"\r\n")
    assert lines[0] == b"POST /v1/conversations HTTP/1.1"
    fields = {}
    for line in lines[1:]:
        name, _, value = line.partition(b":")
        fields[name.strip().lower().decode()] = value.strip().decode()
    assert fields["host"] == f"127.0.0.1:{ports[0]}"
    assert fields["accept"] == "application/json"
    assert fields["authorization"] == f"Bearer {TOKEN}"
    assert fields["x-teekirol-subject"] == SUBJECT
    assert fields["content-type"] == "application/json"
    assert fields["content-length"] == "2"
    for absent in (
        "proxy-authorization",
        "proxy-connection",
        "cookie",
        "via",
        "forwarded",
        "x-forwarded-for",
    ):
        assert absent not in fields

    # The ambient settings do not outlive this case.
    for name in AMBIENT_NETWORK_ENVIRONMENT:
        monkeypatch.delenv(name)
    assert not any(name in os.environ for name in AMBIENT_NETWORK_ENVIRONMENT)


# --------------------------------------------------------------------------- #
# Caller-managed recovery with retained identifiers
# --------------------------------------------------------------------------- #


def test_a_lost_start_repeats_the_retained_key_and_nothing_else() -> None:
    def lose(request: httpx.Request, index: int) -> httpx.Response:
        raise httpx.ReadError("connection reset after dispatch")

    recorder = Recorder(lose, fixed(json_response(201, start_body())))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.start_conversation(idempotency_key=START_KEY)
            assert caught.value.commit_unknown is True
            assert recorder.count == 1
            started = await client.start_conversation(idempotency_key=START_KEY)
            assert started.conversation_id == CONVERSATION_ID
            assert started.created_at == CREATED_AT

    run(scenario())
    assert recorder.count == 2
    for request in recorder.requests:
        assert_prepared(
            request,
            method="POST",
            target=b"/v1/conversations",
            json_body=True,
            idempotency_key=START_KEY,
            body=b"{}",
        )


def test_a_lost_send_is_recovered_only_through_the_bodyless_retry() -> None:
    recorder = Recorder(
        fixed(error_response(503, "temporarily_unavailable", headers={"retry-after": "5"})),
        fixed(json_response(202, receipt_body())),
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                    text=TEXT,
                )
            assert caught.value.commit_unknown is True
            assert caught.value.retry_after_seconds == 5
            assert recorder.count == 1
            receipt = await client.retry_message(
                conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
            )
            assert receipt.message_id == MESSAGE_ID

    run(scenario())
    assert recorder.count == 2
    assert_prepared(
        recorder.requests[0],
        method="POST",
        target=f"{BASE_PATH}/messages".encode(),
        json_body=True,
        body=json.dumps(
            {"clientMessageId": CLIENT_MESSAGE_ID, "text": TEXT}, separators=(",", ":")
        ).encode(),
    )
    assert_prepared(
        recorder.requests[1],
        method="POST",
        target=f"{BASE_PATH}/messages/{CLIENT_MESSAGE_ID}/retry".encode(),
    )


def test_a_lost_proof_is_recovered_only_through_the_bodyless_pair_retry() -> None:
    def lose(request: httpx.Request, index: int) -> httpx.Response:
        raise httpx.ReadTimeout("no answer")

    recorder = Recorder(lose, fixed(json_response(200, {"outcome": "verified"})))

    async def scenario() -> None:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError):
                await client.submit_verification(
                    conversation_id=CONVERSATION_ID,
                    challenge_id=CHALLENGE_ID,
                    submission_id=SUBMISSION_ID,
                    code="482913",
                )
            assert recorder.count == 1
            verdict = await client.retry_verification(
                conversation_id=CONVERSATION_ID,
                challenge_id=CHALLENGE_ID,
                submission_id=SUBMISSION_ID,
            )
            assert verdict == VerificationResult(outcome="verified")

    run(scenario())
    assert recorder.count == 2
    assert b"482913" not in recorder.requests[1].content
    assert_prepared(
        recorder.requests[1],
        method="POST",
        target=(
            f"{BASE_PATH}/verification/{CHALLENGE_ID}/submissions/{SUBMISSION_ID}/retry"
        ).encode(),
    )


def test_an_intentional_handoff_replay_is_only_what_the_caller_asks_for() -> None:
    recorder = Recorder(
        fixed(json_response(200, {"status": "requested"})),
        fixed(json_response(200, state_body(handoff={"status": "requested"}))),
        fixed(json_response(200, {"status": "requested"})),
    )

    async def scenario() -> None:
        async with make_client(recorder) as client:
            first = await client.request_handoff(conversation_id=CONVERSATION_ID)
            assert first.status == "requested"
            assert recorder.count == 1
            state = await client.get_conversation(conversation_id=CONVERSATION_ID)
            assert state is not None
            second = await client.request_handoff(conversation_id=CONVERSATION_ID)
            assert second.status == "requested"

    run(scenario())
    assert recorder.count == 3


def test_no_operation_is_ever_retried_implicitly() -> None:
    def explode(request: httpx.Request, index: int) -> httpx.Response:
        raise httpx.ConnectError("refused")

    recorder = Recorder(explode)

    async def scenario() -> None:
        async with make_client(recorder) as client:
            calls = (
                lambda: client.start_conversation(idempotency_key=START_KEY),
                lambda: client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                    text=TEXT,
                ),
                lambda: client.retry_message(
                    conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
                ),
                lambda: client.get_conversation(conversation_id=CONVERSATION_ID),
                lambda: client.list_messages(conversation_id=CONVERSATION_ID),
                lambda: client.submit_verification(
                    conversation_id=CONVERSATION_ID,
                    challenge_id=CHALLENGE_ID,
                    submission_id=SUBMISSION_ID,
                    code="482913",
                ),
                lambda: client.retry_verification(
                    conversation_id=CONVERSATION_ID,
                    challenge_id=CHALLENGE_ID,
                    submission_id=SUBMISSION_ID,
                ),
                lambda: client.request_handoff(conversation_id=CONVERSATION_ID),
            )
            for index, call in enumerate(calls):
                before = recorder.count
                with pytest.raises(ConversationsNetworkError):
                    await call()
                assert recorder.count == before + 1, index

    run(scenario())
    assert recorder.count == 8


# --------------------------------------------------------------------------- #
# Public signature
# --------------------------------------------------------------------------- #


def test_every_operation_is_keyword_only_with_documented_defaults() -> None:
    constructor = inspect.signature(ConversationsClient.__init__)
    for name in ("base_url", "token", "subject", "timeout"):
        assert constructor.parameters[name].kind is inspect.Parameter.KEYWORD_ONLY
    assert constructor.parameters["timeout"].default == 30.0
    operations = (
        ("start_conversation", ["idempotency_key"]),
        ("send_message", ["conversation_id", "client_message_id", "text"]),
        ("retry_message", ["conversation_id", "client_message_id"]),
        ("get_conversation", ["conversation_id"]),
        ("list_messages", ["conversation_id", "limit", "cursor"]),
        (
            "submit_verification",
            ["conversation_id", "challenge_id", "submission_id", "code"],
        ),
        ("retry_verification", ["conversation_id", "challenge_id", "submission_id"]),
        ("request_handoff", ["conversation_id"]),
    )
    for name, parameters in operations:
        signature = inspect.signature(getattr(ConversationsClient, name))
        assert list(signature.parameters) == ["self", *parameters], name
        for parameter in signature.parameters.values():
            if parameter.name == "self":
                continue
            assert parameter.kind is inspect.Parameter.KEYWORD_ONLY, name
    page = inspect.signature(ConversationsClient.list_messages)
    assert page.parameters["limit"].default is OMITTED
    assert page.parameters["cursor"].default is OMITTED


# --------------------------------------------------------------------------- #
# Safe diagnostics
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "response",
    [
        error_response(400, "invalid_request"),
        raw_response(400, b"unexpected"),
        json_response(200, {"unexpected": True}),
        error_response(503, "temporarily_unavailable", headers={"retry-after": "30"}),
        httpx.Response(200, stream=_UnreadableUncloseable()),
        uncloseable_response(
            b"", status=302, headers={"location": "https://synthetic.invalid/x"}
        ),
    ],
)
def test_no_secret_reaches_any_error_surface(response: httpx.Response) -> None:
    recorder = Recorder(fixed(response))

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                    text=TEXT,
                )
        return caught.value

    error = run(scenario())
    text = " ".join([str(error), repr(error), *[str(arg) for arg in error.args]])
    for secret in (TOKEN, SUBJECT, TEXT, CURSOR, BASE_URL, "482913"):
        assert secret not in text
    assert error.__cause__ is None
    assert error.__context__ is None
    rendered = traceback_text(error)
    assert "httpx" not in rendered
    assert "During handling of the above exception" not in rendered
    assert "The above exception was the direct cause" not in rendered


def traceback_text(error: BaseException) -> str:
    return "".join(traceback.format_exception(error))


def test_the_error_for_a_local_refusal_keeps_no_exception_context() -> None:
    recorder = Recorder()

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsInputError) as caught:
                await client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                    text="   ",
                )
        return caught.value

    error = run(scenario())
    assert error.__cause__ is None
    assert error.__context__ is None
    assert error.commit_unknown is False
    assert recorder.count == 0
    assert TEXT not in str(error)


LOCAL_REFUSALS = (
    ("start_conversation", "startConversation", {"idempotency_key": "not-a-key"}),
    (
        "send_message",
        "sendMessage",
        {
            "conversation_id": CONVERSATION_ID,
            "client_message_id": CLIENT_MESSAGE_ID,
            "text": "   ",
        },
    ),
    (
        "retry_message",
        "retryMessage",
        {"conversation_id": CONVERSATION_ID, "client_message_id": "not-a-uuid"},
    ),
    ("get_conversation", "getConversation", {"conversation_id": CONVERSATION_ID.upper()}),
    ("list_messages", "listMessages", {"conversation_id": CONVERSATION_ID, "limit": 0}),
    (
        "submit_verification",
        "submitVerification",
        {
            "conversation_id": CONVERSATION_ID,
            "challenge_id": CHALLENGE_ID,
            "submission_id": SUBMISSION_ID,
            "code": "",
        },
    ),
    (
        "retry_verification",
        "retryVerification",
        {
            "conversation_id": CONVERSATION_ID,
            "challenge_id": CHALLENGE_ID,
            "submission_id": "not-a-uuid",
        },
    ),
    (
        "request_handoff",
        "requestHandoff",
        {"conversation_id": "8F14E45F-CEEA-4E3D-A0F2-6B1F2F0A9C31"},
    ),
)


@pytest.mark.parametrize(("method", "operation", "kwargs"), LOCAL_REFUSALS)
def test_a_local_refusal_names_the_published_operation(
    method: str, operation: str, kwargs: dict[str, object]
) -> None:
    recorder = Recorder()

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsInputError) as caught:
                await getattr(client, method)(**kwargs)
        return caught.value

    error = run(scenario())
    assert error.code == "invalid_input"
    assert error.status == 0
    assert error.operation == operation
    assert error.request_id is None
    assert error.retry_after_seconds is None
    assert error.commit_unknown is False
    assert error.__context__ is None
    assert error.__cause__ is None
    assert recorder.count == 0


def test_a_constructor_refusal_carries_no_operation() -> None:
    with pytest.raises(ConversationsInputError) as caught:
        make_client(Recorder(), base_url="http://partner.example")
    assert caught.value.operation is None
    assert caught.value.code == "invalid_input"


def test_a_request_that_cannot_be_constructed_is_undispatched_and_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder = Recorder()

    def refuse(*args: object, **kwargs: object) -> object:
        raise httpx.InvalidURL("synthetic construction failure")

    monkeypatch.setattr(httpx, "Request", refuse)

    async def scenario() -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsNetworkError) as caught:
                await client.start_conversation(idempotency_key=START_KEY)
        return caught.value

    error = run(scenario())
    assert error.code == "network_error"
    assert error.status == 0
    # Nothing was sent, so the write cannot have been committed.
    assert error.commit_unknown is False
    assert error.operation == "startConversation"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert "synthetic" not in str(error)
    assert recorder.count == 0


def test_internal_request_and_configuration_representations_carry_no_secrets() -> None:
    client = make_client(Recorder())
    configuration = repr(client._config)  # noqa: SLF001 - representation is the subject
    for secret in (TOKEN, SUBJECT, "authorization", "subject="):
        assert secret not in configuration
    # The configured endpoint is private too, so it stays out of the rendering.
    assert ORIGIN not in configuration
    assert "origin=" not in configuration
    plan = _Plan(
        operation="listMessages",
        method="GET",
        path=f"{BASE_PATH}/messages",
        query=f"?cursor={CURSOR}",
        body=json.dumps({"text": TEXT}).encode("utf-8"),
        idempotency_key=START_KEY,
        success_status=200,
        projector=project_message_page,
    )
    rendered = repr(plan)
    for secret in (CURSOR, TEXT, START_KEY):
        assert secret not in rendered
    # The private request path names a conversation and stays out as well.
    assert CONVERSATION_ID not in rendered
    for name in ("path=", "query=", "body=", "idempotency_key=", "projector="):
        assert name not in rendered
    assert plan.path == f"{BASE_PATH}/messages"
    assert plan.query.endswith(CURSOR)


def test_every_operation_reports_its_published_operation_id() -> None:
    recorder = Recorder(
        *sequence(
            error_response(404, "not_found"),
            error_response(404, "not_found"),
            error_response(404, "not_found"),
            error_response(404, "not_found"),
            error_response(404, "not_found"),
            error_response(404, "not_found"),
            error_response(404, "not_found"),
            error_response(404, "not_found"),
        )
    )
    expected = (
        "startConversation",
        "sendMessage",
        "retryMessage",
        "getConversation",
        "listMessages",
        "submitVerification",
        "retryVerification",
        "requestHandoff",
    )

    async def scenario() -> list[str | None]:
        seen: list[str | None] = []
        async with make_client(recorder) as client:
            calls = (
                lambda: client.start_conversation(idempotency_key=START_KEY),
                lambda: client.send_message(
                    conversation_id=CONVERSATION_ID,
                    client_message_id=CLIENT_MESSAGE_ID,
                    text=TEXT,
                ),
                lambda: client.retry_message(
                    conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
                ),
                lambda: client.get_conversation(conversation_id=CONVERSATION_ID),
                lambda: client.list_messages(conversation_id=CONVERSATION_ID),
                lambda: client.submit_verification(
                    conversation_id=CONVERSATION_ID,
                    challenge_id=CHALLENGE_ID,
                    submission_id=SUBMISSION_ID,
                    code="482913",
                ),
                lambda: client.retry_verification(
                    conversation_id=CONVERSATION_ID,
                    challenge_id=CHALLENGE_ID,
                    submission_id=SUBMISSION_ID,
                ),
                lambda: client.request_handoff(conversation_id=CONVERSATION_ID),
            )
            for call in calls:
                with pytest.raises(ConversationsError) as caught:
                    await call()
                seen.append(caught.value.operation)
        return seen

    assert tuple(run(scenario())) == expected
    assert recorder.count == 8


def test_a_request_id_is_compared_verbatim_across_body_and_header() -> None:
    matched = Recorder(fixed(error_response(404, "not_found", request_id=REQUEST_ID_UPPER)))
    mismatched = Recorder(
        fixed(
            error_response(
                404, "not_found", request_id=REQUEST_ID_UPPER, header_request_id=REQUEST_ID
            )
        )
    )

    async def scenario(recorder: Recorder) -> ConversationsError:
        async with make_client(recorder) as client:
            with pytest.raises(ConversationsError) as caught:
                await client.get_conversation(conversation_id=CONVERSATION_ID)
        return caught.value

    assert run(scenario(matched)).request_id == REQUEST_ID_UPPER
    untrusted = run(scenario(mismatched))
    assert untrusted.code == "invalid_response"
    # The mismatch is not a verdict, so no request ID is retained at all.
    assert untrusted.request_id is None
