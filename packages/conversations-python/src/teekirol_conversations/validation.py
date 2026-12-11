"""Input validation, response projection and wire encoding for the SDK.

Two responsibilities live here, both above the transport:

* **Input validation** turns caller arguments into the exact values the wire
  contract accepts, or raises :class:`~teekirol_conversations.errors.
  ConversationsInputError` before anything is sent. Errors name the offending
  field, never the supplied value.
* **Response projection** decodes one JSON payload into the frozen records of
  :mod:`teekirol_conversations.models`, requiring every declared field and every
  closed enum, tolerating additive optional fields recursively, and raising the
  private :class:`_ResponseShapeError` for anything outside the contract.

The shared pagination cursor is encoded and decoded here so both directions use
one definition. A caller cursor and the non-null branch of a response
``nextCursor`` are the same nonempty Unicode scalar string. On the wire the
cursor is UTF-8 percent-encoded exactly once: only unreserved ASCII
(``A-Z a-z 0-9 - . _ ~``) stays literal, every other byte becomes an uppercase
``%HH`` escape, so a space is ``%20``, a plus is ``%2B`` and a percent is
``%25``. The SDK never inspects, trims, decodes, lengthens or invents a cursor,
and it puts no length policy of its own on one.
"""

from __future__ import annotations

import ipaddress
import json
import math
import re
from typing import (
    Final,
    Mapping,
    NoReturn,
    Sequence,
    TypeAlias,
    TypeVar,
    cast,
)

from teekirol_conversations.errors import ConversationsInputError
from teekirol_conversations.models import (
    Challenge,
    ConversationAccess,
    ConversationHandoff,
    ConversationMessage,
    ConversationStart,
    ConversationState,
    HandoffResult,
    HandoffStatus,
    MessagePage,
    MessageReceipt,
    MessageRole,
    ReceiptStatus,
    VerificationOutcome,
    VerificationResult,
    VerificationState,
)

#: Maximum submitted message text length in UTF-16 code units, measured first.
MAX_MESSAGE_TEXT_UTF16_UNITS: Final = 8000
#: Maximum submitted proof length in UTF-16 code units, measured first.
MAX_VERIFICATION_CODE_UTF16_UNITS: Final = 200
#: Page size the server applies when ``limit`` is omitted.
DEFAULT_LIST_LIMIT: Final = 50
#: Largest page size ``listMessages`` accepts.
MAX_LIST_LIMIT: Final = 100
#: Largest ``Retry-After`` in seconds that is still an exact JavaScript integer.
MAX_RETRY_AFTER_SECONDS: Final = 9007199254740991
#: Default whole-call budget in seconds.
DEFAULT_TIMEOUT_SECONDS: Final = 30.0

#: Hyphenated UUID of any version and either hex case: server message and request
#: identifiers, whose characters are kept verbatim.
UUID_SERVER_PATTERN: Final = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
#: Canonical lowercase UUID of any version: the bearer ``kid`` has no version.
UUID_LOWERCASE_PATTERN: Final = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
)
#: Canonical lowercase UUIDv4: required for C, K, M, H and S.
UUID_V4_PATTERN: Final = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
)
#: Case-sensitive partner pseudonym.
SUBJECT_PATTERN: Final = re.compile(r"[A-Za-z0-9_-]{16,96}")
#: Unpadded base64url of 32 bytes: 42 alphabet characters then a canonically
#: padded final character whose two unused low bits must be zero.
SECRET_PATTERN: Final = re.compile(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")
#: `YYYY-MM-DDTHH:mm:ss.sssZ`, ASCII digits only.
TIMESTAMP_PATTERN: Final = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})"
    r"\.([0-9]{3})Z"
)
_HOST_PATTERN: Final = re.compile(
    r"[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*"
)
#: An origin is exactly a scheme, an authority and an optional root slash. Bare
#: delimiters, paths, queries and fragments therefore fail the match itself.
_ORIGIN_PATTERN: Final = re.compile(
    r"([A-Za-z][A-Za-z0-9+.\-]*)://([^/?#]+)(/)?"
)
#: A bracketed IPv6 literal with an optional decimal port.
_IPV6_AUTHORITY_PATTERN: Final = re.compile(r"\[([0-9A-Fa-f:.]+)\](?::([0-9]*))?")
#: A host name or dotted decimal address with an optional decimal port.
_HOST_AUTHORITY_PATTERN: Final = re.compile(r"([A-Za-z0-9.\-]+)(?::([0-9]*))?")
_DECIMAL_SECONDS_PATTERN: Final = re.compile(r"[0-9]+")
#: The largest accepted ``Retry-After`` spelled out, so a bounded comparison can
#: run before any unbounded integer conversion.
_MAX_RETRY_AFTER_DIGITS: Final = str(MAX_RETRY_AFTER_SECONDS)

#: The only hosts where cleartext HTTP is accepted, as a fixture exception.
LOOPBACK_HOSTS: Final = frozenset({"localhost", "127.0.0.1", "::1"})

#: ECMAScript ``String.prototype.trim`` whitespace and line terminators, which
#: are the blank test for submitted text and proof. U+0085 and U+001C-U+001F are
#: deliberately absent because ECMAScript does not trim them.
ECMASCRIPT_WHITESPACE: Final = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)

_QUERY_UNRESERVED: Final = frozenset(
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
)
_MONTH_DAYS: Final = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
_DEFAULT_PORTS: Final = {"http": 80, "https": 443}

ACCESS_VALUES: Final[tuple[ConversationAccess, ...]] = ("empty", "locked", "verified")
VERIFICATION_STATE_VALUES: Final[tuple[VerificationState, ...]] = (
    "none",
    "issuing",
    "answerable",
    "checking",
    "verified",
    "locked",
    "expired",
    "unavailable",
)
MESSAGE_ROLE_VALUES: Final[tuple[MessageRole, ...]] = (
    "customer",
    "assistant",
    "adviser",
)
VERIFICATION_OUTCOME_VALUES: Final[tuple[VerificationOutcome, ...]] = (
    "verified",
    "mismatched",
    "locked",
    "expired",
)
HANDOFF_STATUS_VALUES: Final[tuple[HandoffStatus, ...]] = (
    "requested",
    "accepted",
    "in_progress",
    "completed",
    "cancelled",
)
RECEIPT_STATUS_VALUES: Final[tuple[ReceiptStatus, ...]] = ("accepted",)


EnumT = TypeVar("EnumT", bound=str)


class _Omitted:
    """Sentinel for an optional argument the caller did not supply."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "OMITTED"


#: Distinguishes "not supplied" from ``None``, ``""`` and ``False``, because only
#: absence omits a request field.
OMITTED: Final[_Omitted] = _Omitted()


class _ResponseShapeError(Exception):
    """Internal marker: the payload is outside the published contract."""

    __slots__ = ()




def _fail(message: str) -> NoReturn:
    """Raise a bounded local input failure naming only an SDK field."""
    raise ConversationsInputError(message)


def utf16_units(value: str) -> int:
    """Count the UTF-16 code units of ``value``.

    A supplementary scalar counts twice and a lone surrogate counts once, which
    is exactly how the contract measures message text and proof.
    """
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def has_lone_surrogate(value: str) -> bool:
    """True when ``value`` contains a code point that is not a Unicode scalar."""
    return any("\ud800" <= character <= "\udfff" for character in value)


def is_blank(value: str) -> bool:
    """True when ECMAScript ``trim`` would reduce ``value`` to the empty string."""
    return value.strip(ECMASCRIPT_WHITESPACE) == ""


# --------------------------------------------------------------------------- #
# Caller arguments
# --------------------------------------------------------------------------- #


def require_uuid_v4(value: object, field: str) -> str:
    """Accept one canonical lowercase UUIDv4 caller identifier."""
    if not isinstance(value, str) or UUID_V4_PATTERN.fullmatch(value) is None:
        _fail(f'"{field}" must be a canonical lowercase UUIDv4.')
    return value


def require_bounded_text(value: object, field: str, max_units: int) -> str:
    """Accept nonblank text of at most ``max_units`` UTF-16 units.

    The bound is measured before the blank test, and the exact caller string is
    returned: the SDK never trims, normalises or re-escapes submitted text.
    """
    if not isinstance(value, str):
        _fail(f'"{field}" must be a string.')
    if utf16_units(value) > max_units:
        _fail(f'"{field}" must be at most {max_units} UTF-16 units before trimming.')
    if is_blank(value):
        _fail(f'"{field}" must not be blank.')
    return value


def require_subject(value: object) -> str:
    """Accept the exact case-sensitive partner subject grammar."""
    if (
        not isinstance(value, str)
        or value != value.strip()
        or SUBJECT_PATTERN.fullmatch(value) is None
    ):
        _fail('"subject" must be 16-96 characters matching [A-Za-z0-9_-]+ with no whitespace.')
    return value


def require_bearer_token(value: object) -> str:
    """Accept exactly ``tkc_<kid>.<secret>`` with no surrounding whitespace."""
    if not isinstance(value, str) or value != value.strip():
        _fail('"token" must be the string tkc_<kid>.<secret> with no whitespace.')
    parts = value.split(".")
    if len(parts) != 2 or not parts[0].startswith("tkc_"):
        _fail('"token" must be tkc_<kid>.<secret> with exactly one dot.')
    kid = parts[0][len("tkc_") :]
    secret = parts[1]
    if UUID_LOWERCASE_PATTERN.fullmatch(kid) is None:
        _fail('"token" kid must be a canonical lowercase UUID.')
    if SECRET_PATTERN.fullmatch(secret) is None:
        _fail('"token" secret must be 43 unpadded base64url characters encoding 32 bytes.')
    return value


def require_origin(value: object) -> str:
    """Accept one verified origin and return its canonical spelling.

    The raw text is judged before any parser can normalise it. An origin is
    exactly a scheme, an authority and an optional root slash: no user
    information, path, query, fragment or bare delimiter is accepted, and no
    character may be whitespace or a control. The authority must be an
    unambiguous host, so an empty port, junk around a bracketed literal and a
    shorthand, hexadecimal or zero-padded numeric address are refused instead of
    being silently rewritten into some other destination.

    The result carries a lowercase scheme and host, a canonical IPv6 or dotted
    decimal spelling, no default port and no trailing slash, so two spellings of
    the same origin compare equal. HTTPS is required, except for an explicit
    cleartext fixture origin on a loopback host.
    """
    if not isinstance(value, str) or not value:
        _fail('"base_url" must be a non-empty absolute URL origin.')
    if _has_space_or_control(value):
        _fail('"base_url" must not contain whitespace or control characters.')
    match = _ORIGIN_PATTERN.fullmatch(value)
    if match is None:
        _fail(
            '"base_url" must be an absolute http or https URL origin with no'
            " path, query or fragment."
        )
    scheme = match.group(1).lower()
    if scheme not in _DEFAULT_PORTS:
        _fail('"base_url" must be an absolute http or https URL origin.')
    authority = match.group(2)
    if "@" in authority:
        _fail('"base_url" must not contain user information.')
    rendered_host, comparison_host, port = _split_authority(authority)
    if scheme != "https" and not (
        scheme == "http" and comparison_host in LOOPBACK_HOSTS
    ):
        _fail('"base_url" must use HTTPS, or HTTP on an explicit loopback address.')
    if port is not None and port != _DEFAULT_PORTS[scheme]:
        return f"{scheme}://{rendered_host}:{port}"
    return f"{scheme}://{rendered_host}"


def _has_space_or_control(value: str) -> bool:
    """True when any character is whitespace or a C0/C1 control.

    Surrounding whitespace is not the only ambiguity: an embedded space, tab,
    newline or control can make two stacks read different authority boundaries.
    """
    for character in value:
        point = ord(character)
        if point < 0x20 or 0x7F <= point <= 0x9F or character.isspace():
            return True
    return False


def _split_authority(authority: str) -> tuple[str, str, int | None]:
    """Return the rendered host, its canonical comparison form and the port."""
    bracketed = _IPV6_AUTHORITY_PATTERN.fullmatch(authority)
    if bracketed is not None:
        canonical_ipv6 = _canonical_ipv6(bracketed.group(1).lower())
        if canonical_ipv6 is None:
            _fail('"base_url" host must be a bracketed IPv6 address.')
        return f"[{canonical_ipv6}]", canonical_ipv6, _port_number(bracketed.group(2))
    named = _HOST_AUTHORITY_PATTERN.fullmatch(authority)
    if named is None:
        _fail('"base_url" host must be an unambiguous DNS name or IP address.')
    canonical_host = _canonical_host(named.group(1).lower())
    if canonical_host is None:
        _fail('"base_url" host must be an unambiguous DNS name or IP address.')
    return canonical_host, canonical_host, _port_number(named.group(2))


def _port_number(text: str | None) -> int | None:
    """Return a decimal port, refusing an empty, overlong or out-of-range one."""
    if text is None:
        return None
    if not text:
        _fail('"base_url" must not contain an empty port.')
    if len(text) > 5:
        _fail('"base_url" port must be between 1 and 65535.')
    port = int(text)
    if not 0 < port <= 65535:
        _fail('"base_url" port must be between 1 and 65535.')
    return port


def _canonical_host(host: str) -> str | None:
    """Return the canonical spelling of a DNS name or dotted decimal address.

    Only a host whose *last* label is numeric is read as an address, which is the
    boundary every URL parser uses. Such an authority is kept only when it is
    already canonical dotted decimal, because a shorthand, hexadecimal, octal or
    zero-padded spelling can resolve to a different destination in different
    stacks. A DNS name whose leading or interior labels are numeric, such as
    ``2026.partner.example``, is unambiguous and stays a name.
    """
    if _HOST_PATTERN.fullmatch(host) is None:
        return None
    if _is_numeric_label(host.rsplit(".", 1)[-1]):
        return _canonical_ipv4(host)
    return host


def _is_numeric_label(label: str) -> bool:
    """True for an all-digit label or a hexadecimal ``0x`` label."""
    if label.isdigit():
        return True
    return (
        len(label) > 2
        and label[:2] == "0x"
        and all(character in "0123456789abcdef" for character in label[2:])
    )


def _canonical_ipv4(host: str) -> str | None:
    """Return ``host`` when it is canonical dotted decimal, otherwise ``None``."""
    labels = host.split(".")
    if len(labels) != 4:
        return None
    for label in labels:
        if not label.isdigit() or len(label) > 3:
            return None
        if len(label) > 1 and label[0] == "0":
            return None
        if int(label) > 255:
            return None
    return host


def _canonical_ipv6(host: str) -> str | None:
    """Return the compressed spelling of an IPv6 literal, or ``None``.

    A literal address is compared and rendered in one canonical form, which is
    also how the reference JavaScript runtime normalises it. The refusal is
    raised by the caller, outside this ``except`` block, so the parser's own
    message never becomes exception context.
    """
    try:
        return str(ipaddress.IPv6Address(host))
    except ValueError:
        return None


def require_timeout(value: object) -> float:
    """Accept one finite positive whole-call budget in seconds.

    An integer too large for a finite float is refused by the same bounded
    verdict, so an extreme argument never surfaces as a conversion failure.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _fail('"timeout" must be a finite positive number of seconds.')
    seconds: float | None = None
    try:
        seconds = float(value)
    except OverflowError:
        seconds = None
    if seconds is None or not math.isfinite(seconds) or seconds <= 0:
        _fail('"timeout" must be a finite positive number of seconds.')
    return seconds


def require_cursor(value: object) -> str:
    """Accept one nonempty Unicode scalar string as an opaque cursor."""
    if not isinstance(value, str) or not value:
        _fail('"cursor" must be the nonempty opaque string from a previous page.')
    if has_lone_surrogate(value):
        _fail('"cursor" must contain only Unicode scalar values.')
    return value


def require_limit(value: object) -> int:
    """Accept an integer page size of 1 through 100, excluding booleans."""
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_LIST_LIMIT:
        _fail(f'"limit" must be an integer between 1 and {MAX_LIST_LIMIT}.')
    return value


def require_list_query(limit: object, cursor: object) -> tuple[int | None, str | None]:
    """Validate the optional page query, keeping omission distinct from a value."""
    resolved_limit = None if limit is OMITTED else require_limit(limit)
    resolved_cursor = None if cursor is OMITTED else require_cursor(cursor)
    return resolved_limit, resolved_cursor


# --------------------------------------------------------------------------- #
# Wire encoding
# --------------------------------------------------------------------------- #


def encode_query_component(value: str) -> str:
    """Percent-encode one query component exactly once, RFC 3986 style.

    Unreserved ASCII stays literal and every other UTF-8 byte becomes an uppercase
    ``%HH`` escape. Callers must reject lone surrogates first; this function never
    replaces them.
    """
    return "".join(
        chr(byte) if byte in _QUERY_UNRESERVED else f"%{byte:02X}"
        for byte in value.encode("utf-8")
    )


def build_query(limit: int | None, cursor: str | None) -> str:
    """Return the exact request-target suffix for the supplied page options.

    Nothing supplied yields zero bytes: the target then ends at the path and never
    carries a question mark. A supplied pair is emitted in the contract order,
    ``limit`` then ``cursor``, each key exactly once.
    """
    parts: list[str] = []
    if limit is not None:
        parts.append(f"limit={encode_query_component(str(limit))}")
    if cursor is not None:
        parts.append(f"cursor={encode_query_component(cursor)}")
    return "" if not parts else "?" + "&".join(parts)


def _json_string(value: str) -> str:
    """Serialise one string compactly, escaping only what JSON requires.

    Non-ASCII scalars stay literal so ordinary Unicode keeps its compact UTF-8
    form. A surrogate unit has no UTF-8 spelling, so it is escaped as ``\\uXXXX``
    even when the same string also carries ordinary non-ASCII text: escaping one
    unit must not inflate every other character in the entity.
    """
    rendered = json.dumps(value, ensure_ascii=False)
    if not has_lone_surrogate(rendered):
        return rendered
    escaped: list[str] = []
    for character in rendered:
        if "\ud800" <= character <= "\udfff":
            escaped.append(f"\\u{ord(character):04x}")
        else:
            escaped.append(character)
    return "".join(escaped)


def encode_json_body(value: Mapping[str, str]) -> bytes:
    """Serialise one closed request object to compact UTF-8 JSON.

    The declared field order is preserved, the separators carry no padding, and
    only a surrogate unit is escaped, so a valid request stays as small as the
    contract's text limits allow.
    """
    pairs = ",".join(
        f"{_json_string(key)}:{_json_string(item)}" for key, item in value.items()
    )
    return ("{" + pairs + "}").encode("utf-8")


# --------------------------------------------------------------------------- #
# Shared scalar grammars used by projections
# --------------------------------------------------------------------------- #


def is_uuid_server(value: str) -> bool:
    """True for a hyphenated UUID of any version in either hex case."""
    return UUID_SERVER_PATTERN.fullmatch(value) is not None


def is_utc_millisecond_timestamp(value: str) -> bool:
    """True for a real UTC calendar instant with exactly millisecond precision.

    The proleptic Gregorian four-digit year range is accepted, including year
    ``0000``, which is a leap year in that calendar.
    """
    match = TIMESTAMP_PATTERN.fullmatch(value)
    if match is None:
        return False
    year, month, day, hour, minute, second, _millisecond = (
        int(group) for group in match.groups()
    )
    if not 1 <= month <= 12:
        return False
    if not 1 <= day <= _days_in_month(year, month):
        return False
    return hour <= 23 and minute <= 59 and second <= 59


def _days_in_month(year: int, month: int) -> int:
    if month == 2 and _is_leap_year(year):
        return 29
    return _MONTH_DAYS[month - 1]


def _is_leap_year(year: int) -> bool:
    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)


def parse_retry_after(value: str | None) -> int | None:
    """Return integer retry seconds, or ``None`` for any other single value.

    Only ASCII decimal digits are accepted. Negative, signed, fractional,
    HTTP-date, duplicated and out-of-range values all yield ``None``; so does a
    missing header, without discarding the verdict that prompted it.

    Leading zeroes are trimmed and the significant digits are compared with the
    largest accepted value before anything is converted, so an arbitrarily long
    header stays a bounded refusal instead of an unbounded integer conversion.
    """
    if value is None or _DECIMAL_SECONDS_PATTERN.fullmatch(value) is None:
        return None
    significant = value.lstrip("0")
    if not significant:
        return 0
    if len(significant) > len(_MAX_RETRY_AFTER_DIGITS):
        return None
    if (
        len(significant) == len(_MAX_RETRY_AFTER_DIGITS)
        and significant > _MAX_RETRY_AFTER_DIGITS
    ):
        return None
    return int(significant)


# --------------------------------------------------------------------------- #
# Response projection
# --------------------------------------------------------------------------- #


JsonObject: TypeAlias = Mapping[str, object]


def _reject_constant(text: str) -> object:
    """Refuse the ``NaN``/``Infinity`` literals that are not JSON."""
    raise ValueError(f"{text} is not a JSON value")


def _utf8_text(body: bytes) -> str | None:
    """Return the body decoded as strict UTF-8, or ``None``.

    Only UTF-8 is accepted, so an alternative encoding cannot change what a
    failure envelope contains. The decode failure itself is discarded here and
    never becomes exception context.
    """
    try:
        return body.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """Build a JSON object, refusing a duplicated member name."""
    unique: dict[str, object] = {}
    for key, value in pairs:
        if key in unique:
            raise _ResponseShapeError("duplicate json member")
        unique[key] = value
    return unique


def decode_json(body: bytes) -> object:
    """Decode one UTF-8 JSON payload, or raise the private shape error.

    The decode failure carries no payload text, offset or parser message into the
    public surface, because none of those leaves this function.
    """
    text = _utf8_text(body)
    decoded = False
    raw: object = None
    if text is not None:
        try:
            raw = json.loads(text, parse_constant=_reject_constant)
            decoded = True
        except (ValueError, RecursionError):
            decoded = False
    if not decoded:
        raise _ResponseShapeError("not json")
    return raw


def _object(value: object, label: str) -> JsonObject:
    if not isinstance(value, dict):
        raise _ResponseShapeError(f"{label} must be an object.")
    return value


def _required(record: JsonObject, key: str, label: str) -> object:
    if key not in record:
        raise _ResponseShapeError(f"{label}.{key} is missing.")
    return record[key]


def _string(record: JsonObject, key: str, label: str) -> str:
    value = _required(record, key, label)
    if not isinstance(value, str) or not value:
        raise _ResponseShapeError(f"{label}.{key} must be a non-empty string.")
    return value


def _text(record: JsonObject, key: str, label: str) -> str:
    value = _required(record, key, label)
    if not isinstance(value, str):
        raise _ResponseShapeError(f"{label}.{key} must be a string.")
    return value


def _uuid(record: JsonObject, key: str, label: str, *, v4: bool) -> str:
    value = _string(record, key, label)
    valid = UUID_V4_PATTERN.fullmatch(value) if v4 else UUID_SERVER_PATTERN.fullmatch(value)
    if valid is None:
        raise _ResponseShapeError(
            f"{label}.{key} must be a {'canonical lowercase UUIDv4' if v4 else 'hyphenated UUID'}."
        )
    return value


def _timestamp(record: JsonObject, key: str, label: str) -> str:
    value = _string(record, key, label)
    if not is_utc_millisecond_timestamp(value):
        raise _ResponseShapeError(
            f"{label}.{key} must be a UTC RFC 3339 timestamp with milliseconds."
        )
    return value


def _enum(
    record: JsonObject, key: str, label: str, values: Sequence[EnumT]
) -> EnumT:
    value = _required(record, key, label)
    if not isinstance(value, str) or value not in values:
        raise _ResponseShapeError(f"{label}.{key} must be one of {', '.join(values)}.")
    return cast("EnumT", value)


def _nullable_object(record: JsonObject, key: str, label: str) -> JsonObject | None:
    value = _required(record, key, label)
    if value is None:
        return None
    if not isinstance(value, dict):
        raise _ResponseShapeError(f"{label}.{key} must be an object or null.")
    return value


def _nullable_uuid(
    record: JsonObject, key: str, label: str, *, v4: bool
) -> str | None:
    if _required(record, key, label) is None:
        return None
    return _uuid(record, key, label, v4=v4)


def _cursor_value(record: JsonObject, key: str, label: str) -> str | None:
    value = _required(record, key, label)
    if value is None:
        return None
    if not isinstance(value, str) or not value:
        raise _ResponseShapeError(f"{label}.{key} must be a nonempty string or null.")
    if has_lone_surrogate(value):
        raise _ResponseShapeError(
            f"{label}.{key} must contain only Unicode scalar values."
        )
    return value


def _array(record: JsonObject, key: str, label: str) -> Sequence[object]:
    value = _required(record, key, label)
    if not isinstance(value, list):
        raise _ResponseShapeError(f"{label}.{key} must be an array.")
    return value


def project_conversation_start(raw: object) -> ConversationStart:
    """Project the 201 ``startConversation`` body."""
    record = _object(raw, "response")
    return ConversationStart(
        conversation_id=_uuid(record, "conversationId", "response", v4=True),
        created_at=_timestamp(record, "createdAt", "response"),
    )


def project_message_receipt(raw: object) -> MessageReceipt:
    """Project the 202 ``sendMessage`` and ``retryMessage`` body."""
    record = _object(raw, "receipt")
    return MessageReceipt(
        conversation_id=_uuid(record, "conversationId", "receipt", v4=True),
        client_message_id=_uuid(record, "clientMessageId", "receipt", v4=True),
        message_id=_uuid(record, "messageId", "receipt", v4=False),
        accepted_at=_timestamp(record, "acceptedAt", "receipt"),
        status=_enum(record, "status", "receipt", RECEIPT_STATUS_VALUES),
    )


def _challenge(value: JsonObject) -> Challenge:
    return Challenge(
        challenge_id=_uuid(value, "challengeId", "state.challenge", v4=True),
        expires_at=_timestamp(value, "expiresAt", "state.challenge"),
    )


def _handoff(value: JsonObject, label: str) -> ConversationHandoff:
    return ConversationHandoff(
        status=_enum(value, "status", label, HANDOFF_STATUS_VALUES)
    )


def project_conversation_state(raw: object) -> ConversationState:
    """Project the 200 ``getConversation`` body."""
    record = _object(raw, "state")
    challenge = _nullable_object(record, "challenge", "state")
    handoff = _nullable_object(record, "handoff", "state")
    return ConversationState(
        conversation_id=_uuid(record, "conversationId", "state", v4=True),
        created_at=_timestamp(record, "createdAt", "state"),
        access=_enum(record, "access", "state", ACCESS_VALUES),
        verification_state=_enum(
            record, "verificationState", "state", VERIFICATION_STATE_VALUES
        ),
        challenge=None if challenge is None else _challenge(challenge),
        retry_submission_id=_nullable_uuid(record, "retrySubmissionId", "state", v4=True),
        handoff=None if handoff is None else _handoff(handoff, "state.handoff"),
    )


def _message(value: object) -> ConversationMessage:
    record = _object(value, "message")
    return ConversationMessage(
        message_id=_uuid(record, "messageId", "message", v4=False),
        role=_enum(record, "role", "message", MESSAGE_ROLE_VALUES),
        created_at=_timestamp(record, "createdAt", "message"),
        text=_text(record, "text", "message"),
    )


def project_message_page(raw: object) -> MessagePage:
    """Project the 200 ``listMessages`` body."""
    record = _object(raw, "page")
    messages = tuple(_message(entry) for entry in _array(record, "messages", "page"))
    return MessagePage(
        messages=messages,
        next_cursor=_cursor_value(record, "nextCursor", "page"),
    )


def project_verification_result(raw: object) -> VerificationResult:
    """Project the 200 ``submitVerification`` and ``retryVerification`` body."""
    record = _object(raw, "verification")
    return VerificationResult(
        outcome=_enum(record, "outcome", "verification", VERIFICATION_OUTCOME_VALUES)
    )


def project_handoff_result(raw: object) -> HandoffResult:
    """Project the 200 ``requestHandoff`` body."""
    return HandoffResult(status=_handoff(_object(raw, "handoff"), "handoff").status)


def read_error_envelope(raw: object) -> tuple[str, str] | None:
    """Read the exact ``{"error":{"code","requestId"}}`` envelope, or ``None``.

    Both levels must hold exactly their declared keys, so no other key is accepted
    and no server text other than a published code and a hyphenated UUID request ID
    can reach a typed error. Success payloads remain free to carry additive
    optional fields; only the failure envelope is closed.
    """
    if not isinstance(raw, dict) or set(raw) != {"error"}:
        return None
    error = raw["error"]
    if not isinstance(error, dict) or set(error) != {"code", "requestId"}:
        return None
    code = error["code"]
    request_id = error["requestId"]
    if not isinstance(code, str) or not code or not isinstance(request_id, str):
        return None
    if not is_uuid_server(request_id):
        return None
    return code, request_id


def decode_error_envelope(body: bytes) -> tuple[str, str] | None:
    """Decode a failure body and read the exact closed envelope, or ``None``.

    A duplicated member anywhere in the document is refused, so no last-wins
    parser precedence can turn two different codes or request IDs into one
    verdict.
    """
    text = _utf8_text(body)
    decoded = False
    raw: object = None
    if text is not None:
        try:
            raw = json.loads(
                text,
                parse_constant=_reject_constant,
                object_pairs_hook=_unique_object,
            )
            decoded = True
        except (ValueError, RecursionError, _ResponseShapeError):
            decoded = False
    if not decoded:
        return None
    return read_error_envelope(raw)
