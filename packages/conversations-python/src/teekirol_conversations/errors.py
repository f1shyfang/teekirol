"""Typed failures for every Teekirol Conversations operation.

One public base class, :class:`ConversationsError`, describes both trusted server
verdicts and client-side failures:

``status``
    The HTTP status of the usable answer, or ``0`` when no usable answer arrived.
``code``
    A published server error code, or one of the four client codes
    ``invalid_input``, ``aborted``, ``network_error`` and ``invalid_response``.
``operation``
    The published camelCase ``operationId`` when the SDK knows it, else ``None``.
``request_id``
    The server request ID, only when the server supplied one the SDK could trust.
``retry_after_seconds``
    Integer seconds, only for a trusted ``rate_limited`` or
    ``temporarily_unavailable`` verdict that carried one valid value.
``commit_unknown``
    ``True`` only when a dispatched write may have been committed, so a caller can
    decide whether the documented idempotent recovery is appropriate.

Messages are assembled solely from these known values. A raw response body, the
submitted text or proof, the token, the subject, a cursor, the URL, request or
response headers, the underlying request and any transport diagnostic are never
retained, formatted, logged or chained. Failures are raised outside the ``except``
block that observed a transport or decoding error, so no exception context keeps
a caught error alive.
"""

from __future__ import annotations

from types import MappingProxyType
from typing import Final, Literal, Mapping, TypeAlias, cast

from teekirol_conversations.models import ConversationOperationId

#: Failure codes the server may return in a closed error envelope.
WireErrorCode: TypeAlias = Literal[
    "invalid_request",
    "invalid_cursor",
    "invalid_credential",
    "insufficient_scope",
    "verification_required",
    "not_found",
    "message_conflict",
    "intake_not_committed",
    "replay_unavailable",
    "verification_unavailable",
    "handoff_closed",
    "turn_pending",
    "payload_too_large",
    "unsupported_media_type",
    "content_refused",
    "rate_limited",
    "temporarily_unavailable",
]

#: Failures the SDK reports without a server verdict.
ClientErrorCode: TypeAlias = Literal[
    "invalid_input", "aborted", "network_error", "invalid_response"
]

#: Every code a :class:`ConversationsError` can carry.
ConversationsErrorCode: TypeAlias = WireErrorCode | ClientErrorCode

#: The one HTTP status each published server code is trustworthy with.
#:
#: A code that arrives with any other status is not a server verdict: the SDK
#: reports ``invalid_response`` with the actual status instead.
WIRE_STATUS: Final[Mapping[WireErrorCode, int]] = MappingProxyType(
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

#: The two codes that carry integer ``Retry-After`` seconds.
RETRY_BEARING_CODES: Final[frozenset[str]] = frozenset(
    {"rate_limited", "temporarily_unavailable"}
)


def wire_status(code: str) -> int | None:
    """Return the contract status for ``code``, or ``None`` when unpublished.

    An unknown code is not a verdict: the caller must report an invalid response
    instead of inferring semantics from a future code.
    """
    known = cast("Mapping[str, int]", WIRE_STATUS)
    return known.get(code)


def is_retry_bearing(code: str) -> bool:
    """True only for the two codes whose responses may carry ``Retry-After``."""
    return code in RETRY_BEARING_CODES


class ConversationsError(Exception):
    """Base typed failure for every Conversations operation.

    The base default ``code`` is ``invalid_request`` so a directly constructed
    instance stays total; every instance the SDK raises passes an explicit code.
    """

    status: int
    code: ConversationsErrorCode
    operation: ConversationOperationId | None
    request_id: str | None
    retry_after_seconds: int | None
    commit_unknown: bool

    def __init__(
        self,
        message: str,
        *,
        status: int = 0,
        code: ConversationsErrorCode = "invalid_request",
        operation: ConversationOperationId | None = None,
        request_id: str | None = None,
        retry_after_seconds: int | None = None,
        commit_unknown: bool = False,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.operation = operation
        self.request_id = request_id
        self.retry_after_seconds = retry_after_seconds
        self.commit_unknown = commit_unknown

    def __repr__(self) -> str:
        """A bounded representation of the known public values only.

        The message is deliberately omitted so no formatted text can grow past
        the fields below.
        """
        return (
            f"{type(self).__name__}(status={self.status!r}, code={self.code!r},"
            f" operation={self.operation!r}, request_id={self.request_id!r},"
            f" retry_after_seconds={self.retry_after_seconds!r},"
            f" commit_unknown={self.commit_unknown!r})"
        )


class ConversationsInputError(ConversationsError):
    """A caller argument failed local validation, so nothing was sent."""

    def __init__(
        self, message: str, *, operation: ConversationOperationId | None = None
    ) -> None:
        super().__init__(
            message, status=0, code="invalid_input", operation=operation
        )


class ConversationsAbortError(ConversationsError):
    """The SDK's own absolute deadline ended the call."""

    def __init__(
        self,
        message: str,
        *,
        commit_unknown: bool,
        operation: ConversationOperationId | None = None,
    ) -> None:
        super().__init__(
            message,
            status=0,
            code="aborted",
            operation=operation,
            commit_unknown=commit_unknown,
        )


class ConversationsNetworkError(ConversationsError):
    """No response arrived, for example a refused redirect or a lost connection."""

    def __init__(
        self,
        message: str,
        *,
        commit_unknown: bool,
        operation: ConversationOperationId | None = None,
    ) -> None:
        super().__init__(
            message,
            status=0,
            code="network_error",
            operation=operation,
            commit_unknown=commit_unknown,
        )


class ConversationsResponseError(ConversationsError):
    """The server answered with something outside the published contract."""

    def __init__(
        self,
        message: str,
        *,
        status: int,
        request_id: str | None,
        commit_unknown: bool = False,
        operation: ConversationOperationId | None = None,
    ) -> None:
        super().__init__(
            message,
            status=status,
            code="invalid_response",
            operation=operation,
            request_id=request_id,
            commit_unknown=commit_unknown,
        )
