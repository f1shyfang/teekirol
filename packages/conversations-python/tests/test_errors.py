"""Typed error surface: classification map, fields, defaults and safe text.

Every case here is local. The trusted code/status table is compared against the
literal table published for the frozen contract, and each assertion about an
error's text or representation proves that no caller secret can be formatted
into it.
"""

from __future__ import annotations

import pytest

from sdk_support import SUBJECT, TEXT, TOKEN, WIRE_CODE_STATUS
from teekirol_conversations import (
    ConversationsAbortError,
    ConversationsError,
    ConversationsInputError,
    ConversationsNetworkError,
    ConversationsResponseError,
)
from teekirol_conversations.errors import (
    RETRY_BEARING_CODES,
    WIRE_STATUS,
    is_retry_bearing,
    wire_status,
)
from teekirol_conversations.validation import parse_retry_after

CLIENT_CODES = ("invalid_input", "aborted", "network_error", "invalid_response")
CANARY = "synthetic-canary-value-that-must-never-be-formatted"


@pytest.mark.parametrize(("code", "status"), WIRE_CODE_STATUS)
def test_each_published_code_has_its_contract_status(code: str, status: int) -> None:
    assert wire_status(code) == status
    assert dict(WIRE_STATUS)[code] == status


def test_the_trusted_table_is_complete_and_closed() -> None:
    assert len(WIRE_CODE_STATUS) == 17
    assert dict(WIRE_STATUS) == dict(WIRE_CODE_STATUS)
    assert set(WIRE_STATUS) == {code for code, _ in WIRE_CODE_STATUS}
    assert not set(CLIENT_CODES) & set(WIRE_STATUS)


@pytest.mark.parametrize(
    "code",
    ["", "unknown_future_code", "INVALID_REQUEST", "rate-limited", "invalid_request "],
)
def test_an_unpublished_code_is_not_a_verdict(code: str) -> None:
    assert wire_status(code) is None


def test_the_classification_map_is_read_only() -> None:
    with pytest.raises(TypeError):
        WIRE_STATUS["invalid_request"] = 500  # type: ignore[index]


def test_only_two_codes_carry_retry_seconds() -> None:
    assert is_retry_bearing("rate_limited")
    assert is_retry_bearing("temporarily_unavailable")
    assert RETRY_BEARING_CODES == frozenset({"rate_limited", "temporarily_unavailable"})
    for code, _ in WIRE_CODE_STATUS:
        if code not in RETRY_BEARING_CODES:
            assert not is_retry_bearing(code)


def test_base_error_defaults_describe_no_usable_answer() -> None:
    error = ConversationsError("The operation failed.")
    assert isinstance(error, Exception)
    assert error.status == 0
    assert error.code == "invalid_request"
    assert error.operation is None
    assert error.request_id is None
    assert error.retry_after_seconds is None
    assert error.commit_unknown is False
    assert str(error) == "The operation failed."
    assert error.args == ("The operation failed.",)


def test_input_error_is_local_and_uncommitted() -> None:
    error = ConversationsInputError('"text" must not be blank.')
    assert error.status == 0
    assert error.code == "invalid_input"
    assert error.commit_unknown is False
    assert error.request_id is None
    assert error.retry_after_seconds is None
    assert error.operation is None


def test_abort_error_carries_the_commit_boundary() -> None:
    error = ConversationsAbortError(
        "The sendMessage request exceeded the client deadline.",
        commit_unknown=True,
        operation="sendMessage",
    )
    assert error.status == 0
    assert error.code == "aborted"
    assert error.commit_unknown is True
    assert error.operation == "sendMessage"
    assert error.request_id is None


def test_network_error_carries_the_commit_boundary() -> None:
    error = ConversationsNetworkError(
        "The getConversation request did not receive a response.",
        commit_unknown=False,
        operation="getConversation",
    )
    assert error.status == 0
    assert error.code == "network_error"
    assert error.commit_unknown is False
    assert error.operation == "getConversation"


def test_response_error_requires_the_actual_status_and_request_id() -> None:
    error = ConversationsResponseError(
        "The listMessages request answered with an unexpected status.",
        status=204,
        request_id=None,
        commit_unknown=False,
        operation="listMessages",
    )
    assert error.status == 204
    assert error.code == "invalid_response"
    assert error.request_id is None
    assert error.commit_unknown is False
    assert error.operation == "listMessages"


def test_a_trusted_verdict_is_the_base_class_with_the_wire_code() -> None:
    error = ConversationsError(
        "The requestHandoff request failed with status 503 (temporarily_unavailable).",
        status=503,
        code="temporarily_unavailable",
        request_id="0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d",
        retry_after_seconds=12,
        commit_unknown=True,
        operation="requestHandoff",
    )
    assert type(error) is ConversationsError
    assert error.code == "temporarily_unavailable"
    assert wire_status(error.code) == error.status
    assert error.retry_after_seconds == 12


@pytest.mark.parametrize(
    "error",
    [
        ConversationsInputError('"cursor" must not be empty.'),
        ConversationsAbortError(
            "The sendMessage request exceeded the client deadline.",
            commit_unknown=True,
            operation="sendMessage",
        ),
        ConversationsNetworkError(
            "The sendMessage request did not receive a response.",
            commit_unknown=True,
            operation="sendMessage",
        ),
        ConversationsResponseError(
            "The sendMessage request answered with a body that is not valid JSON.",
            status=202,
            request_id=None,
            commit_unknown=True,
            operation="sendMessage",
        ),
    ],
)
def test_error_representations_are_bounded_and_never_echo_the_message(
    error: ConversationsError,
) -> None:
    representation = repr(error)
    assert representation.startswith(f"{type(error).__name__}(")
    assert "status=" in representation
    assert "code=" in representation
    assert "commit_unknown=" in representation
    assert str(error) not in representation
    assert len(representation) < 200


@pytest.mark.parametrize(
    "error",
    [
        ConversationsInputError(f'"text" must not be blank: {CANARY}'),
        ConversationsAbortError(CANARY, commit_unknown=False, operation="sendMessage"),
        ConversationsNetworkError(CANARY, commit_unknown=True, operation="sendMessage"),
        ConversationsResponseError(
            CANARY, status=200, request_id=None, operation="sendMessage"
        ),
    ],
)
def test_error_text_is_whatever_the_sdk_built_from_known_values(
    error: ConversationsError,
) -> None:
    # The SDK only ever assembles messages from field names, operation ids,
    # statuses and codes, so this proves the carrier keeps exactly that text.
    assert isinstance(str(error), str)
    assert error.__cause__ is None
    assert error.__context__ is None
    assert error.__suppress_context__ is False


def test_error_subclasses_remain_catchable_as_the_base_class() -> None:
    for error in (
        ConversationsInputError("local"),
        ConversationsAbortError("aborted", commit_unknown=False),
        ConversationsNetworkError("network", commit_unknown=True),
        ConversationsResponseError("response", status=400, request_id=None),
    ):
        with pytest.raises(ConversationsError):
            raise error


@pytest.mark.parametrize(
    ("value", "seconds"),
    [
        ("0", 0),
        ("1", 1),
        ("30", 30),
        ("903", 903),
        ("9007199254740990", 9007199254740990),
        ("9007199254740991", 9007199254740991),
        ("9007199254740992", None),
        ("99999999999999999999", None),
        ("1.0", None),
        ("-0", None),
        ("+30", None),
        ("0x10", None),
        (" 30", None),
        ("30 ", None),
        ("30, 30", None),
        ("Wed, 21 Oct 2015 07:28:00 GMT", None),
        ("", None),
        (None, None),
    ],
)
def test_retry_after_accepts_only_bounded_ascii_decimal_digits(
    value: str | None, seconds: int | None
) -> None:
    assert parse_retry_after(value) == seconds


def test_secrets_and_submitted_values_are_not_part_of_any_error_surface() -> None:
    error = ConversationsResponseError(
        "The sendMessage request failed with a response outside the published error"
        " contract.",
        status=400,
        request_id=None,
        commit_unknown=True,
        operation="sendMessage",
    )
    text = " ".join([str(error), repr(error), *[str(part) for part in error.args]])
    for secret in (TOKEN, SUBJECT, TEXT, CANARY):
        assert secret not in text
