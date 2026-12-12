"""Local validation, wire encoding and response projection matrices.

These checks are pure functions of the SDK: no transport, no client, no server.
Every expectation is a literal from the approved specification or the frozen
OpenAPI artifact, never something the SDK produced.
"""

from __future__ import annotations

import dataclasses

import pytest

from sdk_support import (
    ACCEPTED_AT,
    CHALLENGE_ID,
    CLIENT_MESSAGE_ID,
    CONVERSATION_ID,
    CREATED_AT,
    CURSOR,
    EXPIRES_AT,
    MESSAGE_ID,
    MESSAGE_ID_UPPER,
    REQUEST_ID,
    REQUEST_ID_UPPER,
    SUBMISSION_ID,
    TEXT,
)
from teekirol_conversations import (
    Challenge,
    ConversationHandoff,
    ConversationMessage,
    ConversationStart,
    ConversationState,
    HandoffResult,
    MessagePage,
    MessageReceipt,
    VerificationResult,
)
from teekirol_conversations.errors import ConversationsInputError
from teekirol_conversations.validation import (
    ACCESS_VALUES,
    DEFAULT_LIST_LIMIT,
    DEFAULT_TIMEOUT_SECONDS,
    ECMASCRIPT_WHITESPACE,
    HANDOFF_STATUS_VALUES,
    MAX_LIST_LIMIT,
    MAX_MESSAGE_TEXT_UTF16_UNITS,
    MAX_RETRY_AFTER_SECONDS,
    MAX_VERIFICATION_CODE_UTF16_UNITS,
    MESSAGE_ROLE_VALUES,
    OMITTED,
    VERIFICATION_OUTCOME_VALUES,
    VERIFICATION_STATE_VALUES,
    _ResponseShapeError,
    build_query,
    decode_error_envelope,
    decode_json,
    encode_json_body,
    encode_query_component,
    has_lone_surrogate,
    is_blank,
    is_utc_millisecond_timestamp,
    is_uuid_server,
    parse_retry_after,
    project_conversation_start,
    project_conversation_state,
    project_handoff_result,
    project_message_page,
    project_message_receipt,
    project_verification_result,
    read_error_envelope,
    require_bearer_token,
    require_bounded_text,
    require_cursor,
    require_limit,
    require_list_query,
    require_origin,
    require_subject,
    require_timeout,
    require_uuid_v4,
    utf16_units,
)

ShapeError = _ResponseShapeError

BOUNDS = (
    ("message text", MAX_MESSAGE_TEXT_UTF16_UNITS, "text"),
    ("verification code", MAX_VERIFICATION_CODE_UTF16_UNITS, "code"),
)


def decode_component(encoded: str) -> str:
    """Strictly percent-decode one component once, for an independent check."""
    raw = bytearray()
    index = 0
    while index < len(encoded):
        character = encoded[index]
        if character == "%":
            raw.append(int(encoded[index + 1 : index + 3], 16))
            index += 3
        else:
            raw.extend(character.encode("utf-8"))
            index += 1
    return raw.decode("utf-8")


# --------------------------------------------------------------------------- #
# Identifier, credential and origin grammars
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "value",
    [
        CONVERSATION_ID,
        "00000000-0000-4000-8000-000000000000",
        "ffffffff-ffff-4fff-bfff-ffffffffffff",
        "8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31",
    ],
)
def test_uuid_v4_accepts_canonical_lowercase_version_4(value: str) -> None:
    assert require_uuid_v4(value, "conversation_id") is value


@pytest.mark.parametrize(
    "value",
    [
        "",
        "not-a-uuid",
        CONVERSATION_ID.upper(),
        "8F14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31",
        "8f14e45f-ceea-1e3d-a0f2-6b1f2f0a9c31",  # version 1
        "8f14e45f-ceea-4e3d-c0f2-6b1f2f0a9c31",  # variant c
        "00000000-0000-0000-0000-000000000000",  # nil
        "{" + CONVERSATION_ID + "}",
        "urn:uuid:" + CONVERSATION_ID,
        CONVERSATION_ID.replace("-", ""),
        CONVERSATION_ID + " ",
        " " + CONVERSATION_ID,
        CONVERSATION_ID[:-1],
        CONVERSATION_ID + "0",
        None,
        42,
        True,
        b"8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31",
    ],
)
def test_uuid_v4_rejects_everything_else(value: object) -> None:
    with pytest.raises(ConversationsInputError) as caught:
        require_uuid_v4(value, "conversation_id")
    error = caught.value
    assert error.code == "invalid_input"
    assert error.status == 0
    assert error.operation is None
    assert error.commit_unknown is False
    assert '"conversation_id"' in str(error)
    if isinstance(value, str) and value:
        assert value not in str(error)


@pytest.mark.parametrize(
    "value",
    [
        MESSAGE_ID,
        MESSAGE_ID_UPPER,
        REQUEST_ID,
        REQUEST_ID_UPPER,
        "00000000-0000-0000-0000-000000000000",
        "7a3f2b91-0c6d-0e58-b3a9-1f2d4c6e8a07",
        "7a3f2b91-0c6d-4e58-c3a9-1f2d4c6e8a07",
    ],
)
def test_server_uuid_accepts_any_version_and_hex_case(value: str) -> None:
    assert is_uuid_server(value)


@pytest.mark.parametrize(
    "value",
    [
        "",
        "7a3f2b910c6d4e58b3a91f2d4c6e8a07",
        "7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a0",
        "7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07 ",
        "7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a0g",
        "{7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07}",
    ],
)
def test_server_uuid_rejects_other_shapes(value: str) -> None:
    assert not is_uuid_server(value)


@pytest.mark.parametrize(
    "value",
    [
        "partner-alias_9f3c2a",
        "PARTNER_ALIAS_9F3C2A",
        "a" * 16,
        "a" * 96,
        "-_-_-_-_-_-_-_-_-",
    ],
)
def test_subject_accepts_the_exact_grammar(value: str) -> None:
    assert require_subject(value) is value


@pytest.mark.parametrize(
    "value",
    [
        "",
        "a" * 15,
        "a" * 97,
        "partner alias 9f3c2a",
        "partner-alias_9f3c2a\n",
        " partner-alias_9f3c2a",
        "partner-alias_9f3c2a ",
        "partnér-alias_9f3c2a",
        None,
        9,
        True,
    ],
)
def test_subject_rejects_everything_else(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_subject(value)


@pytest.mark.parametrize(
    "value",
    [
        f"tkc_{CONVERSATION_ID}.{'A' * 43}",
        f"tkc_{CONVERSATION_ID}.{'A' * 42}8",
        f"tkc_{CONVERSATION_ID}.{'z' * 42}w",
        f"tkc_{CONVERSATION_ID}.{'0' * 42}0",
        f"tkc_{CONVERSATION_ID}.{'_' * 42}E",
        # The bearer kid has no version constraint, so a nil UUID is well formed.
        f"tkc_{'0' * 8}-{'0' * 4}-{'0' * 4}-{'0' * 4}-{'0' * 12}.{'A' * 43}",
    ],
)
def test_bearer_token_accepts_the_exact_grammar(value: str) -> None:
    assert require_bearer_token(value) is value


@pytest.mark.parametrize(
    "value",
    [
        "",
        "tkc_short.secret",
        " " + f"tkc_{CONVERSATION_ID}.{'A' * 43}",
        f"tkc_{CONVERSATION_ID}.{'A' * 43} ",
        f"tkc_{CONVERSATION_ID}.{'A' * 43}=",  # padded
        f"tkc_{CONVERSATION_ID}.{'A' * 43}.extra",  # two dots
        f"tkc_{CONVERSATION_ID}.{'A' * 42}",  # 42 characters
        f"tkc_{CONVERSATION_ID}.{'A' * 44}",  # 44 characters
        f"tkc_{CONVERSATION_ID}.{'A' * 42}B",  # non-canonical trailing bits
        f"tkc_{CONVERSATION_ID}.{'A' * 42}D",
        f"tkc_{CONVERSATION_ID.upper()}.{'A' * 43}",  # uppercase kid
        f"tkc_{CONVERSATION_ID.replace('-', '')}.{'A' * 43}",
        f"Bearer {CONVERSATION_ID}.{'A' * 43}",
        f"tkc_{CONVERSATION_ID}.{'A' * 42}.",
        None,
        12,
    ],
)
def test_bearer_token_rejects_everything_else(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_bearer_token(value)


@pytest.mark.parametrize(
    ("value", "canonical"),
    [
        ("https://partner.example", "https://partner.example"),
        ("HTTPS://Partner.Example", "https://partner.example"),
        ("https://partner.example/", "https://partner.example"),
        ("https://partner.example:443", "https://partner.example"),
        ("https://partner.example:443/", "https://partner.example"),
        ("https://partner.example:8443", "https://partner.example:8443"),
        ("https://xn--4ca.example", "https://xn--4ca.example"),
        ("https://10.0.0.1:9443", "https://10.0.0.1:9443"),
        ("http://127.0.0.1:8080", "http://127.0.0.1:8080"),
        ("http://localhost", "http://localhost"),
        ("http://localhost:80", "http://localhost"),
        ("http://[::1]:8080/", "http://[::1]:8080"),
        ("https://[2001:db8::1]", "https://[2001:db8::1]"),
        ("https://[2001:0db8:0:0::1]", "https://[2001:db8::1]"),
        ("HTTP://[::1]", "http://[::1]"),
        ("https://127.0.0.1", "https://127.0.0.1"),
        ("https://127.0.0.1:443/", "https://127.0.0.1"),
        ("http://127.0.0.1", "http://127.0.0.1"),
        ("https://255.255.255.255:8443", "https://255.255.255.255:8443"),
        ("https://0.0.0.0", "https://0.0.0.0"),
        ("https://intranet-host", "https://intranet-host"),
        ("https://[::1]:443", "https://[::1]"),
        ("http://[0:0:0:0:0:0:0:1]", "http://[::1]"),
        ("https://[::ffff:127.0.0.1]", "https://[::ffff:127.0.0.1]"),
        ("https://a.b.c.d", "https://a.b.c.d"),
        # A numeric leading or interior label is a DNS name, not an address: only
        # an authority that ends in a numeric label is read as one.
        ("https://2026.partner.example", "https://2026.partner.example"),
        ("https://partner.2026.example", "https://partner.2026.example"),
        ("https://2026.0.partner.example:8443", "https://2026.0.partner.example:8443"),
    ],
)
def test_origin_accepts_and_canonicalises(value: str, canonical: str) -> None:
    assert require_origin(value) == canonical


@pytest.mark.parametrize(
    "value",
    [
        "",
        " ",
        "partner.example",
        "//partner.example",
        "https:partner.example",
        "https:/partner.example",
        "https://",
        "ftp://partner.example",
        "http://partner.example",
        "https://user@partner.example",
        "https://user:secret@partner.example",
        "https://partner.example/v1",
        "https://partner.example//",
        "https://partner.example?",
        "https://partner.example#",
        "https://partner.example?a=1",
        "https://partner.example#fragment",
        " https://partner.example",
        "https://partner.example ",
        "https://partner.example:0",
        "https://partner.example:65536",
        "https://partner.example:port",
        "https://exa_mple.com",
        "https://exa mple.com",
        "https://%65xample.com",
        "https://éxample.example",
        "https://partnér.example",
        "https://.partner.example",
        "https://partner..example",
        "http://[::2]",
        "https://[1::2::3]",
        "https://[fe80::1%25eth0]",
        "https://[::1]x",
        "http://0.0.0.0",
        "http://127.0.0.2",
        "https://partner.example:",
        "https://[::1]:",
        "https://[::1]:/",
        "https://[::1]junk",
        "https://[::1]junk:8080",
        "https://[::1",
        "https://::1",
        "https://exa mple.com",
        "https://exa\tmple.com",
        "https://exa\nmple.com",
        "https://exa\x00mple.com",
        "https://exa\x7fmple.com",
        "https://exa\u00a0mple.com",
        "https://partner.example\x1c",
        "https://127.1",
        "https://127.0.1",
        "https://2130706433",
        "https://0x7f.0.0.1",
        "https://0X7F.0.0.1",
        "https://0x7f000001",
        "https://0127.0.0.1",
        "https://127.0.0.01",
        "https://256.0.0.1",
        "https://1.2.3.4.5",
        "https://example.123",
        # An authority that ends in a numeric label is an address, so it stays
        # ambiguous unless it is already canonical dotted decimal.
        "https://partner.example.2026",
        "https://2026",
        "https://127.0.0.1.",
        "https://\u200bpartner.example",
        None,
        30,
    ],
)
def test_origin_rejects_everything_else(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_origin(value)


@pytest.mark.parametrize(
    "value",
    [
        "https://partner.example:port",
        "https://[1::2::3]",
        "https://partner.example/v1",
        "https://user:secret@partner.example",
    ],
)
def test_an_origin_refusal_keeps_no_parser_context_or_caller_text(value: str) -> None:
    with pytest.raises(ConversationsInputError) as caught:
        require_origin(value)
    error = caught.value
    assert error.__context__ is None
    assert error.__cause__ is None
    assert error.code == "invalid_input"
    assert value not in str(error)


@pytest.mark.parametrize("value", [30, 0.001, 1, 1e-3, 86_400])
def test_timeout_accepts_finite_positive_seconds(value: float) -> None:
    assert require_timeout(value) == float(value)


@pytest.mark.parametrize(
    "value",
    [
        0,
        0.0,
        -1,
        -0.5,
        True,
        False,
        "30",
        None,
        float("nan"),
        float("inf"),
        float("-inf"),
        10**400,
        -(10**400),
    ],
)
def test_timeout_rejects_everything_else(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_timeout(value)


def test_a_huge_integer_timeout_is_a_bounded_refusal() -> None:
    with pytest.raises(ConversationsInputError) as caught:
        require_timeout(10**400)
    error = caught.value
    assert error.code == "invalid_input"
    assert error.__context__ is None
    assert error.__cause__ is None
    assert str(10**400) not in str(error)


def test_documented_defaults() -> None:
    assert DEFAULT_LIST_LIMIT == 50
    assert MAX_LIST_LIMIT == 100
    assert MAX_MESSAGE_TEXT_UTF16_UNITS == 8000
    assert MAX_VERIFICATION_CODE_UTF16_UNITS == 200
    assert DEFAULT_TIMEOUT_SECONDS == 30.0
    assert MAX_RETRY_AFTER_SECONDS == 9007199254740991


# --------------------------------------------------------------------------- #
# Text, proof, page size and cursor bounds
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(("label", "max_units", "field"), BOUNDS)
def test_text_bounds_use_utf16_units_before_trimming(
    label: str, max_units: int, field: str
) -> None:
    exact_ascii = "a" * max_units
    assert require_bounded_text(exact_ascii, field, max_units) is exact_ascii
    exact_astral = "😀" * (max_units // 2)
    assert utf16_units(exact_astral) == max_units
    assert require_bounded_text(exact_astral, field, max_units) is exact_astral
    assert require_bounded_text("😀" * (max_units // 2) + "a" * (max_units % 2), field, max_units)
    exact_surrogates = "\ud800" * max_units
    assert utf16_units(exact_surrogates) == max_units
    assert require_bounded_text(exact_surrogates, field, max_units) is exact_surrogates

    with pytest.raises(ConversationsInputError) as too_long:
        require_bounded_text("a" * (max_units + 1), field, max_units)
    assert f"at most {max_units} UTF-16 units" in str(too_long.value)
    with pytest.raises(ConversationsInputError):
        require_bounded_text("😀" * (max_units // 2 + 1), field, max_units)
    with pytest.raises(ConversationsInputError):
        require_bounded_text("\ud800" * (max_units + 1), field, max_units)
    # The bound is measured before trimming, so padding cannot hide an overrun.
    with pytest.raises(ConversationsInputError):
        require_bounded_text(" " * (max_units + 1) + "a", field, max_units)


@pytest.mark.parametrize("whitespace", list(ECMASCRIPT_WHITESPACE))
def test_ecmascript_whitespace_alone_is_blank(whitespace: str) -> None:
    assert is_blank(whitespace)
    with pytest.raises(ConversationsInputError) as blank_text:
        require_bounded_text(whitespace, "text", MAX_MESSAGE_TEXT_UTF16_UNITS)
    assert "must not be blank" in str(blank_text.value)
    with pytest.raises(ConversationsInputError) as blank_code:
        require_bounded_text(
            whitespace + whitespace, "code", MAX_VERIFICATION_CODE_UTF16_UNITS
        )
    assert "must not be blank" in str(blank_code.value)
    # The unit bound is measured first, so an over-long blank value reports the
    # bound instead of blankness.
    with pytest.raises(ConversationsInputError) as over_long:
        require_bounded_text(
            whitespace * (MAX_VERIFICATION_CODE_UTF16_UNITS + 1),
            "code",
            MAX_VERIFICATION_CODE_UTF16_UNITS,
        )
    assert "UTF-16 units" in str(over_long.value)


@pytest.mark.parametrize("value", ["\u0085", "\u001c", "\u001d", "\u001e", "\u001f", "a"])
def test_characters_outside_ecmascript_trim_are_not_blank(value: str) -> None:
    assert not is_blank(value)
    assert require_bounded_text(value, "text", MAX_MESSAGE_TEXT_UTF16_UNITS) is value


def test_whitespace_set_membership_is_exact() -> None:
    assert set(ECMASCRIPT_WHITESPACE) == {
        "\u0009",
        "\u000a",
        "\u000b",
        "\u000c",
        "\u000d",
        "\u0020",
        "\u00a0",
        "\u1680",
        "\u2000",
        "\u2001",
        "\u2002",
        "\u2003",
        "\u2004",
        "\u2005",
        "\u2006",
        "\u2007",
        "\u2008",
        "\u2009",
        "\u200a",
        "\u2028",
        "\u2029",
        "\u202f",
        "\u205f",
        "\u3000",
        "\ufeff",
    }
    assert "\u0085" not in ECMASCRIPT_WHITESPACE
    assert "\u001c" not in ECMASCRIPT_WHITESPACE


def test_text_preserves_the_exact_supplied_string() -> None:
    supplied = "  Café \u00a0e\u0301\n\t😀\ud800  "
    assert require_bounded_text(supplied, "text", MAX_MESSAGE_TEXT_UTF16_UNITS) is supplied
    assert utf16_units("😀") == 2
    assert utf16_units("\ud800") == 1


@pytest.mark.parametrize("value", [None, 42, True, b"text", ["text"]])
def test_text_rejects_non_strings(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_bounded_text(value, "text", MAX_MESSAGE_TEXT_UTF16_UNITS)


@pytest.mark.parametrize("value", [1, 2, 50, 99, 100])
def test_limit_accepts_integers_in_range(value: int) -> None:
    assert require_limit(value) == value


@pytest.mark.parametrize(
    "value", [0, -1, 101, 1.0, 1.5, True, False, "25", None, float("nan")]
)
def test_limit_rejects_everything_else(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_limit(value)


@pytest.mark.parametrize("value", ["a", CURSOR, "😀", "\ufffd", " ", "A +%2B/é"])
def test_cursor_accepts_nonempty_scalar_strings(value: str) -> None:
    assert require_cursor(value) is value


@pytest.mark.parametrize(
    "value", ["", "\ud800", "\udfff", "a\ud800b", None, 42, True, b"cursor"]
)
def test_cursor_rejects_empty_non_scalar_and_non_string(value: object) -> None:
    with pytest.raises(ConversationsInputError):
        require_cursor(value)


def test_cursor_scalar_test_separates_supplementary_from_surrogates() -> None:
    assert not has_lone_surrogate("😀\ufffd")
    assert has_lone_surrogate("\ud800")
    assert has_lone_surrogate("\udfff")
    assert has_lone_surrogate("a\ud83db")


def test_no_cursor_length_policy_is_applied() -> None:
    long_cursor = "é" * 100_000
    assert require_cursor(long_cursor) is long_cursor
    suffix = build_query(None, long_cursor)
    # Six percent-encoded bytes per scalar and no truncation of any kind.
    assert suffix == "?cursor=" + "%C3%A9" * 100_000
    assert decode_component(suffix[len("?cursor=") :]) == long_cursor


def test_a_long_response_cursor_is_projected_verbatim() -> None:
    long_cursor = "😀" * 100_000
    page = project_message_page({"messages": [], "nextCursor": long_cursor})
    assert page.next_cursor is long_cursor


@pytest.mark.parametrize(
    ("limit", "cursor", "resolved"),
    [
        (OMITTED, OMITTED, (None, None)),
        (1, OMITTED, (1, None)),
        (OMITTED, "a", (None, "a")),
        (100, CURSOR, (100, CURSOR)),
        (OMITTED, " ", (None, " ")),
    ],
)
def test_list_query_keeps_omission_distinct(
    limit: object, cursor: object, resolved: tuple[int | None, str | None]
) -> None:
    assert require_list_query(limit, cursor) == resolved


@pytest.mark.parametrize(
    ("limit", "cursor"),
    [
        (None, OMITTED),
        (OMITTED, None),
        (False, OMITTED),
        (OMITTED, False),
        (OMITTED, ""),
        (0, OMITTED),
        (101, OMITTED),
        ("7", OMITTED),
    ],
)
def test_explicit_null_empty_and_false_are_not_omission(
    limit: object, cursor: object
) -> None:
    with pytest.raises(ConversationsInputError):
        require_list_query(limit, cursor)


def test_omitted_sentinel_is_not_confused_with_values() -> None:
    assert repr(OMITTED) == "OMITTED"
    assert OMITTED is not None
    assert OMITTED is not False


# --------------------------------------------------------------------------- #
# Shared cursor encoding: literal vectors from the approved specification
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("limit", "cursor", "suffix", "decoded"),
    [
        (None, None, "", {}),
        (1, None, "?limit=1", {"limit": "1"}),
        (
            7,
            "A +%2B/é",
            "?limit=7&cursor=A%20%2B%252B%2F%C3%A9",
            {"limit": "7", "cursor": "A +%2B/é"},
        ),
        (
            None,
            "azAZ09-._~*😀\ufffd",
            "?cursor=azAZ09-._~%2A%F0%9F%98%80%EF%BF%BD",
            {"cursor": "azAZ09-._~*😀\ufffd"},
        ),
    ],
)
def test_prepared_query_suffix_and_decoded_values(
    limit: int | None, cursor: str | None, suffix: str, decoded: dict[str, str]
) -> None:
    prepared = build_query(limit, cursor)
    assert prepared == suffix
    assert prepared.isascii()
    assert "+" not in prepared
    if prepared:
        assert prepared.startswith("?")
        parsed: dict[str, str] = {}
        for pair in prepared[1:].split("&"):
            key, _, value = pair.partition("=")
            parsed[decode_component(key)] = decode_component(value)
        assert parsed == decoded
    else:
        assert "?" not in prepared


def test_query_encoding_leaves_only_unreserved_ascii_literal() -> None:
    reserved = "!*'();:@&=+$,/?#[]%\"<>\\^`{|} "
    assert "~" not in reserved
    for character in reserved:
        encoded = encode_query_component(character)
        assert encoded == f"%{ord(character):02X}", character
    unreserved = "azAZ09-._~"
    assert encode_query_component(unreserved) == unreserved
    assert encode_query_component(" ") == "%20"
    assert encode_query_component("+") == "%2B"
    assert encode_query_component("%") == "%25"
    assert encode_query_component("%2B") == "%252B"
    assert encode_query_component("é😀") == "%C3%A9%F0%9F%98%80"
    assert encode_component_round_trip("é😀") == "é😀"


def encode_component_round_trip(value: str) -> str:
    return decode_component(encode_query_component(value))


def test_query_component_preserves_scalar_order_and_normalisation() -> None:
    value = "e\u0301é😀\ufffd\uffff"
    assert decode_component(encode_query_component(value)) == value


# --------------------------------------------------------------------------- #
# Request entity encoding
# --------------------------------------------------------------------------- #


def test_empty_objects_serialise_to_two_bytes() -> None:
    assert encode_json_body({}) == b"{}"


def test_message_entity_bytes_are_compact_ordered_and_utf8() -> None:
    body = encode_json_body({"clientMessageId": CLIENT_MESSAGE_ID, "text": "héllo 😀"})
    assert body == (
        b'{"clientMessageId":"2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8",'
        b'"text":"h\xc3\xa9llo \xf0\x9f\x98\x80"}'
    )
    assert b"\\u" not in body
    assert b": " not in body


def test_verification_entity_bytes_keep_contract_field_order() -> None:
    body = encode_json_body(
        {
            "challengeId": CHALLENGE_ID,
            "submissionId": SUBMISSION_ID,
            "code": "482913",
        }
    )
    assert body.startswith(b'{"challengeId":"c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",')
    assert b'"submissionId":"9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a"' in body
    assert body.endswith(b'"code":"482913"}')


def test_lone_surrogates_use_well_formed_json_escapes() -> None:
    body = encode_json_body({"clientMessageId": CLIENT_MESSAGE_ID, "text": "a\ud800b"})
    assert b'"text":"a\\ud800b"' in body
    body.decode("utf-8")  # the entity stays valid UTF-8


def test_surrogate_units_are_escaped_separately_and_counted_as_two() -> None:
    pair = "\ud83d\ude00"  # one scalar written as two surrogate units
    assert utf16_units(pair) == 2
    assert require_bounded_text(pair, "text", MAX_MESSAGE_TEXT_UTF16_UNITS) is pair
    body = encode_json_body({"clientMessageId": CLIENT_MESSAGE_ID, "text": pair})
    assert b'"text":"\\ud83d\\ude00"' in body
    body.decode("utf-8")


def test_ascii_fallback_does_not_escape_ordinary_unicode() -> None:
    mixed = encode_json_body({"text": "café"})
    assert b"caf\xc3\xa9" in mixed
    assert b"\\u00e9" not in mixed


def test_a_surrogate_unit_does_not_inflate_the_rest_of_the_entity() -> None:
    body = encode_json_body({"text": "café 😀 \ud800"})
    # Only the unpaired unit is escaped; the scalars around it stay compact UTF-8.
    assert body == b'{"text":"caf\xc3\xa9 \xf0\x9f\x98\x80 \\ud800"}'
    assert b"\\u00e9" not in body
    # Exactly one escape, and the entity stays valid UTF-8 and valid JSON text.
    assert body.count(b"\\u") == 1
    assert body.decode("utf-8") == '{"text":"café 😀 \\ud800"}'


# --------------------------------------------------------------------------- #
# Timestamps and retry seconds
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "value",
    [
        CREATED_AT,
        ACCEPTED_AT,
        EXPIRES_AT,
        "2024-02-29T23:59:59.999Z",
        "2000-02-29T00:00:00.000Z",
        "0000-02-29T00:00:00.000Z",
        "0000-01-01T00:00:00.000Z",
        "9999-12-31T23:59:59.999Z",
    ],
)
def test_timestamp_accepts_real_utc_millisecond_instants(value: str) -> None:
    assert is_utc_millisecond_timestamp(value)


@pytest.mark.parametrize(
    "value",
    [
        "",
        "2025-01-15T09:30:00Z",
        "2025-01-15T09:30:00.00Z",
        "2025-01-15T09:30:00.0000Z",
        "2025-01-15T09:30:00.000",
        "2025-01-15T09:30:00.000+00:00",
        "2025-01-15t09:30:00.000z",
        "2025-01-15 09:30:00.000Z",
        "2023-02-29T00:00:00.000Z",
        "1900-02-29T00:00:00.000Z",
        "2100-02-29T00:00:00.000Z",
        "0000-02-30T00:00:00.000Z",
        "2025-13-01T00:00:00.000Z",
        "2025-00-10T00:00:00.000Z",
        "2025-01-00T00:00:00.000Z",
        "2025-01-32T00:00:00.000Z",
        "2025-01-15T24:00:00.000Z",
        "2025-01-15T09:60:00.000Z",
        "2025-01-15T09:30:60.000Z",
        "-001-01-01T00:00:00.000Z",
        "12025-01-15T09:30:00.000Z",
        "٢٠٢٥-01-15T09:30:00.000Z",
        " 2025-01-15T09:30:00.000Z",
        "2025-01-15T09:30:00.000Z ",
    ],
)
def test_timestamp_rejects_everything_else(value: str) -> None:
    assert not is_utc_millisecond_timestamp(value)


@pytest.mark.parametrize(
    ("value", "seconds"),
    [
        ("0", 0),
        ("30", 30),
        ("007", 7),
        ("9007199254740991", 9007199254740991),
        ("000", 0),
        ("0" * 5_000, 0),
        (f"000{MAX_RETRY_AFTER_SECONDS}", MAX_RETRY_AFTER_SECONDS),
        (None, None),
        ("", None),
        ("9007199254740992", None),
        (f"{MAX_RETRY_AFTER_SECONDS}0", None),
        ("10000000000000000", None),
        ("9" * 5_000, None),
        (f"{'0' * 5_000}{MAX_RETRY_AFTER_SECONDS}0", None),
        ("1.5", None),
        ("-1", None),
        ("+1", None),
        (" 30", None),
        ("30 ", None),
        ("1e3", None),
        ("Wed, 21 Oct 2015 07:28:00 GMT", None),
        ("٣٠", None),
    ],
)
def test_retry_after_accepts_only_ascii_decimal_digits(
    value: str | None, seconds: int | None
) -> None:
    assert parse_retry_after(value) == seconds


# --------------------------------------------------------------------------- #
# JSON decoding
# --------------------------------------------------------------------------- #


def test_json_decoding_accepts_only_ordinary_json_documents() -> None:
    assert decode_json(b'{"a":1}') == {"a": 1}
    assert decode_json(b"null") is None
    # The body is strict UTF-8: ordinary scalars survive unchanged.
    raw_utf8 = '{"text":"café 😀"}'.encode("utf-8")
    assert decode_json(raw_utf8) == {"text": "café 😀"}


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"   ",
        b"not json",
        b'{"a":1} trailing',
        b'{"a":NaN}',
        b'{"a":Infinity}',
        b'{"a":-Infinity}',
        b"NaN",
        b"\xff{}",
        b"\xef\xbb\xbf{}",
        '{"a":1}'.encode("utf-16-le"),
        '{"a":1}'.encode("utf-32-be"),
    ],
)
def test_json_decoding_refuses_constants_and_invalid_encodings(body: bytes) -> None:
    with pytest.raises(ShapeError):
        decode_json(body)


def test_a_json_refusal_echoes_no_payload_text_or_parser_detail() -> None:
    canary = "synthetic-canary-that-must-not-be-echoed"
    with pytest.raises(ShapeError) as caught:
        decode_json(('{"a":"%s"} oops' % canary).encode("utf-8"))
    error = caught.value
    assert canary not in str(error)
    assert "line 1" not in str(error)
    assert error.__context__ is None
    assert error.__cause__ is None


def test_the_exact_envelope_is_read_from_a_decoded_body() -> None:
    body = ('{"error":{"code":"not_found","requestId":"%s"}}' % REQUEST_ID).encode()
    assert decode_error_envelope(body) == ("not_found", REQUEST_ID)
    assert decode_error_envelope(b"not json") is None
    assert decode_error_envelope(b'{"error":{"code":"not_found","requestId":NaN}}') is None


@pytest.mark.parametrize(
    "body",
    [
        # A duplicated member at either level is refused rather than last-wins.
        (
            '{{"error":{{"code":"not_found","code":"invalid_request",'
            '"requestId":"{request_id}"}}}}'
        ),
        (
            '{{"error":{{"code":"not_found","requestId":"{request_id}"}},'
            '"error":{{"code":"not_found","requestId":"{request_id}"}}}}'
        ),
        '{{"error":{{"code":"not_found","requestId":"{request_id}",' + '"requestId":"{other}"}}}}',
    ],
)
def test_a_duplicated_envelope_member_is_refused(body: str) -> None:
    encoded = body.format(request_id=REQUEST_ID, other=REQUEST_ID_UPPER).encode("utf-8")
    assert decode_error_envelope(encoded) is None


def test_a_duplicated_member_in_a_success_body_keeps_the_parser_default() -> None:
    # Only the failure envelope is closed; a success payload keeps last-wins.
    assert decode_json(b'{"a":1,"a":2}') == {"a": 2}


# --------------------------------------------------------------------------- #
# Response projections
# --------------------------------------------------------------------------- #


def test_projects_the_conversation_start() -> None:
    assert project_conversation_start(start_payload()) == ConversationStart(
        conversation_id=CONVERSATION_ID, created_at=CREATED_AT
    )


def start_payload() -> dict[str, object]:
    return {"conversationId": CONVERSATION_ID, "createdAt": CREATED_AT}


def receipt_payload() -> dict[str, object]:
    return {
        "conversationId": CONVERSATION_ID,
        "clientMessageId": CLIENT_MESSAGE_ID,
        "messageId": MESSAGE_ID_UPPER,
        "acceptedAt": ACCEPTED_AT,
        "status": "accepted",
    }


def state_payload() -> dict[str, object]:
    return {
        "conversationId": CONVERSATION_ID,
        "createdAt": CREATED_AT,
        "access": "verified",
        "verificationState": "verified",
        "challenge": {"challengeId": CHALLENGE_ID, "expiresAt": EXPIRES_AT},
        "retrySubmissionId": SUBMISSION_ID,
        "handoff": {"status": "in_progress"},
    }


def page_payload() -> dict[str, object]:
    return {
        "messages": [
            {
                "messageId": MESSAGE_ID_UPPER,
                "role": "customer",
                "createdAt": ACCEPTED_AT,
                "text": "",
            },
            {
                "messageId": MESSAGE_ID,
                "role": "adviser",
                "createdAt": EXPIRES_AT,
                "text": "Ça va? 😀",
            },
        ],
        "nextCursor": CURSOR,
    }


def verification_payload() -> dict[str, object]:
    return {"outcome": "locked"}


def handoff_payload() -> dict[str, object]:
    return {"status": "cancelled"}


def test_projects_the_message_receipt_with_mixed_case_server_id() -> None:
    receipt = project_message_receipt(receipt_payload())
    assert receipt == MessageReceipt(
        conversation_id=CONVERSATION_ID,
        client_message_id=CLIENT_MESSAGE_ID,
        message_id=MESSAGE_ID_UPPER,
        accepted_at=ACCEPTED_AT,
        status="accepted",
    )


def test_projects_the_full_conversation_state() -> None:
    state = project_conversation_state(state_payload())
    assert state == ConversationState(
        conversation_id=CONVERSATION_ID,
        created_at=CREATED_AT,
        access="verified",
        verification_state="verified",
        challenge=Challenge(challenge_id=CHALLENGE_ID, expires_at=EXPIRES_AT),
        retry_submission_id=SUBMISSION_ID,
        handoff=ConversationHandoff(status="in_progress"),
    )


def test_projects_explicit_nulls_in_the_state() -> None:
    payload = {
        "conversationId": CONVERSATION_ID,
        "createdAt": CREATED_AT,
        "access": "locked",
        "verificationState": "unavailable",
        "challenge": None,
        "retrySubmissionId": None,
        "handoff": None,
    }
    state = project_conversation_state(payload)
    assert state.challenge is None
    assert state.retry_submission_id is None
    assert state.handoff is None


def test_projects_the_message_page_as_an_immutable_tuple() -> None:
    page = project_message_page(page_payload())
    assert isinstance(page.messages, tuple)
    assert page.messages == (
        ConversationMessage(
            message_id=MESSAGE_ID_UPPER,
            role="customer",
            created_at=ACCEPTED_AT,
            text="",
        ),
        ConversationMessage(
            message_id=MESSAGE_ID,
            role="adviser",
            created_at=EXPIRES_AT,
            text="Ça va? 😀",
        ),
    )
    assert page.next_cursor == CURSOR


def test_projects_a_last_page_with_a_null_cursor() -> None:
    page = project_message_page({"messages": [], "nextCursor": None})
    assert page == MessagePage(messages=(), next_cursor=None)


def test_projects_the_verification_verdict_and_handoff_status() -> None:
    assert project_verification_result(verification_payload()) == VerificationResult(
        outcome="locked"
    )
    assert project_handoff_result(handoff_payload()) == HandoffResult(
        status="cancelled"
    )


def test_records_are_frozen_and_slotted() -> None:
    record = project_conversation_start(start_payload())
    with pytest.raises(dataclasses.FrozenInstanceError):
        record.created_at = "2025-01-15T09:30:00.001Z"  # type: ignore[misc]
    assert not hasattr(record, "__dict__")
    page = project_message_page(page_payload())
    with pytest.raises(AttributeError):
        page.messages.append(page.messages[0])  # type: ignore[attr-defined]


def test_record_representations_omit_transcript_text_and_cursor() -> None:
    page = project_message_page(page_payload())
    message = page.messages[0]
    # The values are still there as typed attributes, equality and projections.
    assert message.text == ""
    assert page.messages[1].text == "Ça va? 😀"
    assert page.next_cursor == CURSOR
    assert page == MessagePage(messages=page.messages, next_cursor=CURSOR)
    # ... and neither reaches any record representation.
    for rendered in (repr(message), repr(page), str(message), str(page)):
        assert "Ça va? 😀" not in rendered
        assert CURSOR not in rendered
        assert "text=" not in rendered
        assert "next_cursor=" not in rendered
    assert repr(message) == (
        f"ConversationMessage(message_id={MESSAGE_ID_UPPER!r}, role='customer',"
        f" created_at={ACCEPTED_AT!r})"
    )


def test_a_long_transcript_text_cannot_grow_a_record_representation() -> None:
    canary = "synthetic-transcript-canary"
    message = ConversationMessage(
        message_id=MESSAGE_ID,
        role="customer",
        created_at=ACCEPTED_AT,
        text=canary + "x" * 200_000,
    )
    page = MessagePage(messages=(message,), next_cursor=canary + "y" * 200_000)
    for rendered in (repr(message), repr(page)):
        assert canary not in rendered
        assert len(rendered) < 1_024
    assert message.text.startswith(canary)
    assert page.next_cursor is not None and page.next_cursor.startswith(canary)


def test_additive_fields_are_ignored_recursively() -> None:
    payload = state_payload()
    payload["partnertrace"] = "synthetic"
    payload["challenge"] = {
        "challengeId": CHALLENGE_ID,
        "expiresAt": EXPIRES_AT,
        "providerHandle": "synthetic",
    }
    payload["handoff"] = {"status": "requested", "operatorName": "synthetic"}
    state = project_conversation_state(payload)
    assert state.handoff == ConversationHandoff(status="requested")
    assert state.challenge == Challenge(
        challenge_id=CHALLENGE_ID, expires_at=EXPIRES_AT
    )


def test_every_closed_enum_member_is_accepted() -> None:
    assert ACCESS_VALUES == ("empty", "locked", "verified")
    assert VERIFICATION_STATE_VALUES == (
        "none",
        "issuing",
        "answerable",
        "checking",
        "verified",
        "locked",
        "expired",
        "unavailable",
    )
    assert MESSAGE_ROLE_VALUES == ("customer", "assistant", "adviser")
    assert VERIFICATION_OUTCOME_VALUES == ("verified", "mismatched", "locked", "expired")
    assert HANDOFF_STATUS_VALUES == (
        "requested",
        "accepted",
        "in_progress",
        "completed",
        "cancelled",
    )
    for access in ACCESS_VALUES:
        for verification_state in VERIFICATION_STATE_VALUES:
            payload = state_payload()
            payload["access"] = access
            payload["verificationState"] = verification_state
            assert project_conversation_state(payload).access == access
    for role in MESSAGE_ROLE_VALUES:
        payload = page_payload()
        messages = payload["messages"]
        assert isinstance(messages, list)
        messages[0]["role"] = role
        assert project_message_page(payload).messages[0].role == role
    for outcome in VERIFICATION_OUTCOME_VALUES:
        assert (
            project_verification_result({"outcome": outcome}).outcome == outcome
        )
    for status in HANDOFF_STATUS_VALUES:
        assert project_handoff_result({"status": status}).status == status
        payload = state_payload()
        payload["handoff"] = {"status": status}
        assert project_conversation_state(payload).handoff == ConversationHandoff(
            status=status
        )


PROJECTIONS = (
    ("start", project_conversation_start, start_payload),
    ("receipt", project_message_receipt, receipt_payload),
    ("state", project_conversation_state, state_payload),
    ("page", project_message_page, page_payload),
    ("verification", project_verification_result, verification_payload),
    ("handoff", project_handoff_result, handoff_payload),
)

REQUIRED_FIELDS = {
    "start": ("conversationId", "createdAt"),
    "receipt": (
        "conversationId",
        "clientMessageId",
        "messageId",
        "acceptedAt",
        "status",
    ),
    "state": (
        "conversationId",
        "createdAt",
        "access",
        "verificationState",
        "challenge",
        "retrySubmissionId",
        "handoff",
    ),
    "page": ("messages", "nextCursor"),
    "verification": ("outcome",),
    "handoff": ("status",),
}


@pytest.mark.parametrize(("name", "projector", "payload"), PROJECTIONS)
def test_every_required_field_must_be_present(
    name: str, projector: object, payload: object
) -> None:
    for field in REQUIRED_FIELDS[name]:
        body = payload()
        del body[field]
        with pytest.raises(ShapeError):
            projector(body)


@pytest.mark.parametrize(("name", "projector", "payload"), PROJECTIONS)
@pytest.mark.parametrize("value", [[], "text", 7, True, None])
def test_non_object_records_are_rejected(
    name: str, projector: object, payload: object, value: object
) -> None:
    with pytest.raises(ShapeError):
        projector(value)


@pytest.mark.parametrize(
    ("projector", "payload", "change"),
    [
        (project_conversation_start, start_payload, ("conversationId", CONVERSATION_ID.upper())),
        (
            project_conversation_start,
            start_payload,
            ("conversationId", "8f14e45f-ceea-1e3d-a0f2-6b1f2f0a9c31"),
        ),
        (project_conversation_start, start_payload, ("conversationId", 7)),
        (project_conversation_start, start_payload, ("conversationId", "")),
        (project_conversation_start, start_payload, ("createdAt", "2025-01-15T09:30:00Z")),
        (
            project_conversation_start,
            start_payload,
            ("createdAt", "2025-01-15T09:30:00.000Z "),
        ),
        (project_message_receipt, receipt_payload, ("messageId", "not-a-uuid")),
        (project_message_receipt, receipt_payload, ("clientMessageId", CLIENT_MESSAGE_ID.upper())),
        (project_message_receipt, receipt_payload, ("status", "pending")),
        (project_message_receipt, receipt_payload, ("status", None)),
        (project_message_receipt, receipt_payload, ("acceptedAt", 7)),
        (project_conversation_state, state_payload, ("access", "open")),
        (project_conversation_state, state_payload, ("access", None)),
        (project_conversation_state, state_payload, ("verificationState", "pending")),
        (project_conversation_state, state_payload, ("challenge", "challenge")),
        (project_conversation_state, state_payload, ("challenge", [])),
        (project_conversation_state, state_payload, ("retrySubmissionId", "x")),
        (project_conversation_state, state_payload, ("handoff", {"status": "open"})),
        (project_conversation_state, state_payload, ("handoff", {"status": None})),
        (
            project_conversation_state,
            state_payload,
            ("challenge", {"challengeId": CHALLENGE_ID}),
        ),
        (
            project_conversation_state,
            state_payload,
            ("challenge", {"challengeId": CHALLENGE_ID, "expiresAt": "soon"}),
        ),
        (project_message_page, page_payload, ("messages", {})),
        (project_message_page, page_payload, ("messages", "messages")),
        (project_message_page, page_payload, ("nextCursor", "")),
        (project_message_page, page_payload, ("nextCursor", 7)),
        (project_message_page, page_payload, ("nextCursor", "\ud800")),
        (project_message_page, page_payload, ("nextCursor", "\udfff")),
        (project_message_page, page_payload, ("nextCursor", True)),
        (project_verification_result, verification_payload, ("outcome", "maybe")),
        (project_verification_result, verification_payload, ("outcome", None)),
        (project_handoff_result, handoff_payload, ("status", "pending")),
    ],
)
def test_out_of_contract_members_are_rejected(
    projector: object, payload: object, change: tuple[str, object]
) -> None:
    key, value = change
    body = payload()
    body[key] = value
    with pytest.raises(ShapeError):
        projector(body)


@pytest.mark.parametrize(
    "message", [{}, {"messageId": MESSAGE_ID, "role": "customer", "createdAt": ACCEPTED_AT}]
)
def test_a_message_missing_required_fields_is_rejected(message: dict[str, object]) -> None:
    with pytest.raises(ShapeError):
        project_message_page({"messages": [message], "nextCursor": None})


def test_message_text_may_be_empty_but_must_be_a_string() -> None:
    page = project_message_page(
        {
            "messages": [
                {
                    "messageId": MESSAGE_ID,
                    "role": "customer",
                    "createdAt": ACCEPTED_AT,
                    "text": "",
                }
            ],
            "nextCursor": None,
        }
    )
    assert page.messages[0].text == ""
    with pytest.raises(ShapeError):
        project_message_page(
            {
                "messages": [
                    {
                        "messageId": MESSAGE_ID,
                        "role": "customer",
                        "createdAt": ACCEPTED_AT,
                        "text": None,
                    }
                ],
                "nextCursor": None,
            }
        )


def test_projection_messages_never_echo_the_payload() -> None:
    secret = "synthetic-cursor-that-must-not-be-echoed"
    with pytest.raises(ShapeError) as caught:
        project_conversation_state(
            {
                "conversationId": CONVERSATION_ID,
                "createdAt": CREATED_AT,
                "access": "empty",
                "verificationState": "none",
                "challenge": None,
                "retrySubmissionId": None,
                "handoff": {"status": secret},
            }
        )
    assert secret not in str(caught.value)


# --------------------------------------------------------------------------- #
# Error envelope reading
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "envelope",
    [
        {"error": {"code": "not_found", "requestId": REQUEST_ID}},
        {"error": {"code": "not_found", "requestId": REQUEST_ID_UPPER}},
    ],
)
def test_reads_the_exact_closed_envelope(envelope: object) -> None:
    assert read_error_envelope(envelope) is not None


@pytest.mark.parametrize(
    "envelope",
    [
        None,
        [],
        "error",
        {},
        {"error": None},
        {"error": []},
        {"error": {"code": "not_found"}},
        {"error": {"requestId": REQUEST_ID}},
        {"error": {"code": "", "requestId": REQUEST_ID}},
        {"error": {"code": 7, "requestId": REQUEST_ID}},
        {"error": {"code": "not_found", "requestId": "not-a-uuid"}},
        {"error": {"code": "not_found", "requestId": REQUEST_ID + "Z"}},
        {"error": {"code": "not_found", "requestId": REQUEST_ID, "detail": "x"}},
        {"error": {"code": "not_found", "requestId": REQUEST_ID}, "detail": "x"},
        {"error": {"code": "not_found", "requestId": REQUEST_ID}, "error2": {}},
    ],
)
def test_rejects_any_other_envelope(envelope: object) -> None:
    assert read_error_envelope(envelope) is None
