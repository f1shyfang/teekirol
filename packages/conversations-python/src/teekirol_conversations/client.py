"""The entered async client for the Teekirol Conversations preview HTTP API.

One :class:`ConversationsClient` owns one immutable origin, credential and
subject for its whole life::

    async with ConversationsClient(
        base_url="https://partner.example",
        token=token,
        subject=subject,
    ) as client:
        started = await client.start_conversation(idempotency_key=key)

Entering opens one private pooled HTTPX async transport and exiting closes it on
success, on exception and on cancellation. Every call is keyword-only, is built
from the private configuration only, and sends exactly one ``Authorization``, one
``X-Teekirol-Subject`` and ``Accept: application/json``; the JSON media type and
the start key appear only where the contract declares them, and a bodyless
request carries no JSON value and no media type.

The client refuses redirects as transport failures, keeps no cookie jar, disables
environment trust and extra authentication, never retries, never replays a
request and never inspects what it sends beyond the validation in
:mod:`teekirol_conversations.validation`. Each call owns one absolute monotonic
deadline across connection, headers, the complete body read and response cleanup,
and that deadline is checked again immediately before an outcome is delivered, so
expiry raises :class:`~teekirol_conversations.errors.ConversationsAbortError` even
when it happens during close. An ordinary cleanup failure inside the budget keeps
a completed, validated answer, and ordinary task cancellation still propagates as
:class:`asyncio.CancelledError` after bounded cleanup.

Two private hooks exist only so ordinary mock transports and fast deadline tests
can drive the same code path. They are constructor keywords prefixed with an
underscore, they accept only an :class:`httpx.AsyncBaseTransport` and a monotonic
clock callable, and they change nothing about the public trust boundary.
"""

from __future__ import annotations

import asyncio
import contextlib
import time
from dataclasses import dataclass, field
from types import TracebackType
from typing import (
    AsyncIterator,
    Callable,
    Final,
    Generic,
    Iterator,
    Literal,
    TypeVar,
    cast,
)

import httpx

from teekirol_conversations.errors import (
    ConversationsAbortError,
    ConversationsError,
    ConversationsInputError,
    ConversationsNetworkError,
    ConversationsResponseError,
    WireErrorCode,
    is_retry_bearing,
    wire_status,
)
from teekirol_conversations.models import (
    ConversationOperationId,
    ConversationStart,
    ConversationState,
    HandoffResult,
    MessagePage,
    MessageReceipt,
    VerificationResult,
)
from teekirol_conversations.validation import (
    DEFAULT_TIMEOUT_SECONDS,
    MAX_MESSAGE_TEXT_UTF16_UNITS,
    MAX_VERIFICATION_CODE_UTF16_UNITS,
    OMITTED,
    _Omitted,
    _ResponseShapeError,
    build_query,
    decode_error_envelope,
    decode_json,
    encode_json_body,
    is_uuid_server,
    parse_retry_after,
    project_conversation_start,
    project_conversation_state,
    project_handoff_result,
    project_message_page,
    project_message_receipt,
    project_verification_result,
    require_bearer_token,
    require_bounded_text,
    require_list_query,
    require_origin,
    require_subject,
    require_timeout,
    require_uuid_v4,
)

#: Path prefix of every version 1 route.
BASE_PATH: Final = "/v1/conversations"

#: The five statuses Fetch treats as redirects; ``redirect: "error"`` therefore
#: refuses them as transport failures. Other 3xx answers are outside the contract.
REDIRECT_STATUSES: Final = frozenset({301, 302, 303, 307, 308})

#: The single code whose trusted POST verdict leaves the write ambiguous.
AMBIGUOUS_CODE: Final = "temporarily_unavailable"

PlanT = TypeVar("PlanT")


@dataclass(frozen=True, slots=True)
class _Config:
    """The immutable private configuration of one client.

    The origin, the authorization value, the subject and the budget are validated
    once in the constructor. The origin, the credential and the subject stay out of
    the representation, so formatting this holder can never print the configured
    endpoint or a secret.
    """

    origin: str = field(repr=False)
    authorization: str = field(repr=False)
    subject: str = field(repr=False)
    timeout: float


@dataclass(frozen=True, slots=True)
class _Plan(Generic[PlanT]):
    """One prepared operation: the only description the transport ever sees.

    The request path, target, entity and retained start key are excluded from the
    representation, because a conversation, challenge or submission identifier, a
    cursor, submitted text or an idempotency key must not become formatted text.
    """

    operation: ConversationOperationId
    method: Literal["GET", "POST"]
    path: str = field(repr=False)
    query: str = field(repr=False)
    body: bytes | None = field(repr=False)
    idempotency_key: str | None = field(repr=False)
    success_status: int
    projector: Callable[[object], PlanT] = field(repr=False)


@dataclass(slots=True)
class _DispatchOutcome:
    """What the transport attempt observed, kept free of any exception object."""

    status: int = 0
    read_complete: bool = False
    timed_out: bool = False
    transport_failed: bool = False
    cleanup_failed: bool = False


class _CloseRecordingStream(httpx.AsyncByteStream):
    """A transparent delegate that keeps only an ordinary ``aclose`` fault.

    HTTPX closes the response's own stream from inside its read pipeline, before
    the content decoder and the chunker have finished flushing. A fault from that
    close must neither look like a read or decode failure nor truncate a body
    that already arrived, so iteration is forwarded unchanged and only ``aclose``
    is observed. An ordinary exception there becomes one recorded cleanup
    disposition with no retained exception of its own; task cancellation is a
    ``BaseException`` and still propagates unchanged. This is a boundary wrapper,
    not a body reader: ``Response.aread`` still does all the reading and decoding.
    """

    __slots__ = ("_outcome", "_stream")

    def __init__(
        self, stream: httpx.AsyncByteStream, outcome: _DispatchOutcome
    ) -> None:
        self._stream = stream
        self._outcome = outcome

    async def __aiter__(self) -> AsyncIterator[bytes]:
        # The declared async-generator shape of ``httpx.AsyncByteStream`` itself,
        # forwarded chunk for chunk: a read fault still reaches the caller as one.
        async for chunk in self._stream:
            yield chunk

    async def aclose(self) -> None:
        try:
            await self._stream.aclose()
        except Exception:
            # One bounded disposition: no transport detail and no traceback.
            self._outcome.cleanup_failed = True


@contextlib.contextmanager
def _operation_scope(operation: ConversationOperationId) -> Iterator[None]:
    """Name the published operation on a local validation failure.

    Argument validation runs before any plan exists, so the failure would
    otherwise report no operation. Only the field name is carried over: the
    original error is re-raised, so no second exception or context is created.
    """
    try:
        yield
    except ConversationsInputError as error:
        if error.operation is None:
            error.operation = operation
        raise


class ConversationsClient:
    """Async client bound to one origin, credential and subject tuple.

    The configuration is validated in the constructor and never changes. Calls
    are only valid inside ``async with``; use one instance per
    origin/credential/subject tuple.
    """

    def __init__(
        self,
        *,
        base_url: str,
        token: str,
        subject: str,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        _transport: httpx.AsyncBaseTransport | None = None,
        _clock: Callable[[], float] | None = None,
    ) -> None:
        self._config = _Config(
            origin=require_origin(base_url),
            authorization=f"Bearer {require_bearer_token(token)}",
            subject=require_subject(subject),
            timeout=require_timeout(timeout),
        )
        self._clock: Callable[[], float] = _clock if _clock is not None else time.monotonic
        self._injected_transport = _transport
        self._entered: httpx.AsyncBaseTransport | None = None

    async def __aenter__(self) -> ConversationsClient:
        """Open the private transport for this entered session."""
        if self._entered is not None:
            raise ConversationsInputError(
                "the client is already entered; use one session at a time."
            )
        transport = self._injected_transport
        if transport is None:
            transport = httpx.AsyncHTTPTransport(verify=True, trust_env=False, retries=0)
        await transport.__aenter__()
        self._entered = transport
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Close the transport on success, exception or cancellation."""
        transport = self._entered
        self._entered = None
        if transport is not None:
            await transport.aclose()

    @property
    def subject(self) -> str:
        """The immutable subject this client authenticates as."""
        return self._config.subject

    async def start_conversation(self, *, idempotency_key: str) -> ConversationStart:
        """POST ``/v1/conversations`` with the caller's start key; 201."""
        with _operation_scope("startConversation"):
            return await self._execute(
                _Plan(
                    operation="startConversation",
                    method="POST",
                    path=BASE_PATH,
                    query="",
                    body=encode_json_body({}),
                    idempotency_key=require_uuid_v4(idempotency_key, "idempotency_key"),
                    success_status=201,
                    projector=project_conversation_start,
                )
            )

    async def send_message(
        self, *, conversation_id: str, client_message_id: str, text: str
    ) -> MessageReceipt:
        """POST one message under a client message ID; 202."""
        with _operation_scope("sendMessage"):
            return await self._execute(
                _Plan(
                    operation="sendMessage",
                    method="POST",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id"), "messages"
                    ),
                    query="",
                    body=encode_json_body(
                        {
                            "clientMessageId": require_uuid_v4(
                                client_message_id, "client_message_id"
                            ),
                            "text": require_bounded_text(
                                text, "text", MAX_MESSAGE_TEXT_UTF16_UNITS
                            ),
                        }
                    ),
                    idempotency_key=None,
                    success_status=202,
                    projector=project_message_receipt,
                )
            )

    async def retry_message(
        self, *, conversation_id: str, client_message_id: str
    ) -> MessageReceipt:
        """POST the bodyless retry for a committed client message ID; 202."""
        with _operation_scope("retryMessage"):
            return await self._execute(
                _Plan(
                    operation="retryMessage",
                    method="POST",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id"),
                        f"messages/{require_uuid_v4(client_message_id, 'client_message_id')}"
                        "/retry",
                    ),
                    query="",
                    body=None,
                    idempotency_key=None,
                    success_status=202,
                    projector=project_message_receipt,
                )
            )

    async def get_conversation(self, *, conversation_id: str) -> ConversationState:
        """GET one conversation state; 200."""
        with _operation_scope("getConversation"):
            return await self._execute(
                _Plan(
                    operation="getConversation",
                    method="GET",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id")
                    ),
                    query="",
                    body=None,
                    idempotency_key=None,
                    success_status=200,
                    projector=project_conversation_state,
                )
            )

    async def list_messages(
        self,
        *,
        conversation_id: str,
        limit: int | _Omitted = OMITTED,
        cursor: str | _Omitted = OMITTED,
    ) -> MessagePage:
        """GET one page of currently authorized messages; 200.

        ``limit`` and ``cursor`` default to the omission sentinel, so ``None``,
        ``""`` and ``False`` stay distinct from an absent argument and are
        rejected instead of silently omitted.
        """
        with _operation_scope("listMessages"):
            page_limit, page_cursor = require_list_query(limit, cursor)
            return await self._execute(
                _Plan(
                    operation="listMessages",
                    method="GET",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id"), "messages"
                    ),
                    query=build_query(page_limit, page_cursor),
                    body=None,
                    idempotency_key=None,
                    success_status=200,
                    projector=project_message_page,
                )
            )

    async def submit_verification(
        self,
        *,
        conversation_id: str,
        challenge_id: str,
        submission_id: str,
        code: str,
    ) -> VerificationResult:
        """POST one proof submission for an answerable challenge; 200."""
        with _operation_scope("submitVerification"):
            return await self._execute(
                _Plan(
                    operation="submitVerification",
                    method="POST",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id"),
                        "verification",
                    ),
                    query="",
                    body=encode_json_body(
                        {
                            "challengeId": require_uuid_v4(challenge_id, "challenge_id"),
                            "submissionId": require_uuid_v4(
                                submission_id, "submission_id"
                            ),
                            "code": require_bounded_text(
                                code, "code", MAX_VERIFICATION_CODE_UTF16_UNITS
                            ),
                        }
                    ),
                    idempotency_key=None,
                    success_status=200,
                    projector=project_verification_result,
                )
            )

    async def retry_verification(
        self, *, conversation_id: str, challenge_id: str, submission_id: str
    ) -> VerificationResult:
        """POST the bodyless retry for one challenge and submission pair; 200."""
        with _operation_scope("retryVerification"):
            return await self._execute(
                _Plan(
                    operation="retryVerification",
                    method="POST",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id"),
                        "verification/"
                        f"{require_uuid_v4(challenge_id, 'challenge_id')}/submissions/"
                        f"{require_uuid_v4(submission_id, 'submission_id')}/retry",
                    ),
                    query="",
                    body=None,
                    idempotency_key=None,
                    success_status=200,
                    projector=project_verification_result,
                )
            )

    async def request_handoff(self, *, conversation_id: str) -> HandoffResult:
        """POST one explicit adviser request; 200."""
        with _operation_scope("requestHandoff"):
            return await self._execute(
                _Plan(
                    operation="requestHandoff",
                    method="POST",
                    path=_conversation_path(
                        require_uuid_v4(conversation_id, "conversation_id"), "handoff"
                    ),
                    query="",
                    body=encode_json_body({}),
                    idempotency_key=None,
                    success_status=200,
                    projector=project_handoff_result,
                )
            )

    # ----------------------------------------------------------------- #
    # Dispatch
    # ----------------------------------------------------------------- #

    async def _execute(self, plan: _Plan[PlanT]) -> PlanT:
        transport = self._entered
        if transport is None:
            raise ConversationsInputError(
                "the client must be entered with 'async with' before it is called.",
                operation=plan.operation,
            )
        deadline = self._clock() + self._config.timeout
        request = self._prepare(plan)
        dispatched = plan.method == "POST"
        remaining = deadline - self._clock()
        if remaining <= 0:
            raise ConversationsAbortError(
                _abort_before_dispatch_message(plan.operation),
                commit_unknown=False,
                operation=plan.operation,
            )
        outcome = _DispatchOutcome()
        response: httpx.Response | None = None
        body = b""
        try:
            async with asyncio.timeout(remaining):
                response = await transport.handle_async_request(request)
                outcome.status = response.status_code
                if outcome.status not in REDIRECT_STATUSES:
                    # HTTPX's own complete-body read, unchanged, over a stream
                    # whose own close is observed instead of escaping as a read
                    # fault or truncating the decoder and chunker flush. The
                    # entered transport is an async one, so this is the normal
                    # shape; ``Response.stream`` is typed as the sync/async union,
                    # so the guard is what keeps the delegate's type exact and
                    # leaves a wrong-type stream to HTTPX's own rejection.
                    stream = response.stream
                    if isinstance(stream, httpx.AsyncByteStream):
                        response.stream = _CloseRecordingStream(stream, outcome)
                    body = await response.aread()
                    outcome.read_complete = True
        except TimeoutError:
            # Only this call's own expired budget is an abort. A ``TimeoutError``
            # a transport raises on its own, while the budget still holds, is one
            # more transport-side failure and never ends the call as a timeout.
            if self._expired(deadline):
                outcome.timed_out = True
            else:
                outcome.transport_failed = True
        except Exception:
            # Every other transport-side failure stays a bounded network fault.
            # asyncio.CancelledError is a BaseException, so an ordinary task
            # cancellation is never captured here and still propagates.
            outcome.transport_failed = True
        finally:
            if response is not None:
                # A redirect body and an interrupted body stream are both closed
                # inside whatever is left of this call's budget, so a stalled
                # stream cannot outlive the call. A close fault already seen at
                # the end of a complete read is kept, not overwritten.
                closed = await self._close(response, deadline)
                outcome.cleanup_failed = outcome.cleanup_failed or not closed
        # This call's own deadline covers cleanup too, so it is checked once more
        # immediately before any outcome is classified or delivered. Expiry wins
        # over a redirect, a transport failure and a cleanup failure alike.
        if outcome.timed_out or self._expired(deadline):
            raise ConversationsAbortError(
                _abort_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        if outcome.transport_failed:
            raise ConversationsNetworkError(
                _network_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        if response is None:
            raise ConversationsNetworkError(
                _network_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        if outcome.cleanup_failed and not outcome.read_complete:
            # No complete answer was read and its stream could not be closed
            # inside the budget, so nothing trustworthy is left to report. A
            # cleanup failure after a complete read keeps that answer instead.
            raise ConversationsNetworkError(
                _incomplete_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        if outcome.status in REDIRECT_STATUSES:
            raise ConversationsNetworkError(
                _redirect_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        status = outcome.status
        if not 200 <= status <= 299:
            if self._expired(deadline):
                raise ConversationsAbortError(
                    _abort_message(plan.operation, dispatched),
                    commit_unknown=dispatched,
                    operation=plan.operation,
                )
            failure = self._failure(plan, dispatched, status, response.headers, body)
            # Classifying the answer counts against the same budget as reading it,
            # so the verdict is checked once more before it is handed back.
            if self._expired(deadline):
                raise ConversationsAbortError(
                    _abort_message(plan.operation, dispatched),
                    commit_unknown=dispatched,
                    operation=plan.operation,
                )
            raise failure
        if self._expired(deadline):
            raise ConversationsAbortError(
                _abort_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        projected: PlanT | None = None
        rejected: ConversationsResponseError | None = None
        try:
            projected = self._success(plan, dispatched, status, response.headers, body)
        except ConversationsResponseError as error:
            rejected = error
        # The budget covers classification too, so the check runs on whichever
        # outcome is about to be handed back, valid or invalid alike.
        if self._expired(deadline):
            raise ConversationsAbortError(
                _abort_message(plan.operation, dispatched),
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        if rejected is not None:
            raise rejected
        return cast("PlanT", projected)

    def _expired(self, deadline: float) -> bool:
        """True when the whole-call budget is already spent."""
        return self._clock() >= deadline

    async def _close(self, response: httpx.Response, deadline: float) -> bool:
        """Close one response within the remaining budget.

        The result is ``True`` only when the stream is closed. A cleanup failure,
        including one that outlived the budget, is reported as a boolean and its
        exception is discarded, so no transport detail is retained. It never gets
        a second budget of its own and it never waits twice. An ordinary task
        cancellation still propagates instead of being converted.
        """
        remaining = deadline - self._clock()
        closed = True
        try:
            async with asyncio.timeout(remaining if remaining > 0 else 0.0):
                await response.aclose()
        except TimeoutError:
            closed = False
        except Exception:
            closed = False
        return closed

    def _prepare(self, plan: _Plan[PlanT]) -> httpx.Request:
        """Build one request, or fail as an undispatched network fault.

        The origin and every identifier are already validated, so a construction
        failure can only come from the transport stack. It stays a bounded typed
        failure, never a raw HTTPX exception or an exception chain, and nothing is
        sent.
        """
        built: httpx.Request | None = None
        try:
            built = self._build(plan)
        except Exception:
            built = None
        if built is None:
            raise ConversationsNetworkError(
                f"The {plan.operation} request could not be constructed.",
                commit_unknown=False,
                operation=plan.operation,
            )
        return built

    def _build(self, plan: _Plan[PlanT]) -> httpx.Request:
        headers = {
            "accept": "application/json",
            "authorization": self._config.authorization,
            "x-teekirol-subject": self._config.subject,
        }
        if plan.body is not None:
            headers["content-type"] = "application/json"
        if plan.idempotency_key is not None:
            headers["idempotency-key"] = plan.idempotency_key
        return httpx.Request(
            plan.method,
            f"{self._config.origin}{plan.path}{plan.query}",
            headers=headers,
            content=plan.body,
        )

    def _failure(
        self,
        plan: _Plan[PlanT],
        dispatched: bool,
        status: int,
        headers: httpx.Headers,
        body: bytes,
    ) -> ConversationsError:
        request_id = _request_id(headers)
        # Duplicated envelope members are refused while decoding, so a last-wins
        # parse cannot turn two different codes into one trusted verdict.
        envelope = decode_error_envelope(body)
        if envelope is None:
            return ConversationsResponseError(
                f"The {plan.operation} request failed with a response outside"
                " the published error contract.",
                status=status,
                request_id=None,
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        code, envelope_request_id = envelope
        if wire_status(code) != status or request_id != envelope_request_id:
            # An untrusted answer keeps no request ID, no retry delay and no verdict.
            return ConversationsResponseError(
                f"The {plan.operation} request failed with a response outside"
                " the published error contract.",
                status=status,
                request_id=None,
                commit_unknown=dispatched,
                operation=plan.operation,
            )
        retry_after = _retry_after(headers) if is_retry_bearing(code) else None
        return ConversationsError(
            f"The {plan.operation} request failed with status {status} ({code}).",
            status=status,
            code=cast("WireErrorCode", code),
            request_id=request_id,
            retry_after_seconds=retry_after,
            # Only a trusted POST verdict may leave the write ambiguous.
            commit_unknown=dispatched and code == AMBIGUOUS_CODE,
            operation=plan.operation,
        )

    def _success(
        self,
        plan: _Plan[PlanT],
        dispatched: bool,
        status: int,
        headers: httpx.Headers,
        body: bytes,
    ) -> PlanT:
        request_id = _request_id(headers)

        def invalid(reason: str) -> ConversationsResponseError:
            return ConversationsResponseError(
                f"The {plan.operation} request answered with {reason}.",
                status=status,
                request_id=request_id,
                commit_unknown=dispatched,
                operation=plan.operation,
            )

        if status != plan.success_status:
            raise invalid("an unexpected status")
        raw: object = None
        decoded = True
        try:
            raw = decode_json(body)
        except _ResponseShapeError:
            decoded = False
        if not decoded:
            raise invalid("a body that is not valid JSON")
        projected: PlanT | None = None
        shaped = True
        try:
            projected = plan.projector(raw)
        except _ResponseShapeError:
            shaped = False
        if not shaped:
            raise invalid("a body outside the published contract")
        return cast("PlanT", projected)


def _conversation_path(conversation_id: str, suffix: str | None = None) -> str:
    base = f"{BASE_PATH}/{conversation_id}"
    return base if suffix is None else f"{base}/{suffix}"


def _request_id(headers: httpx.Headers) -> str | None:
    """Return the single trusted ``X-Request-Id`` value, or ``None``."""
    values = headers.get_list("x-request-id")
    if len(values) != 1:
        return None
    value = values[0]
    return value if is_uuid_server(value) else None


def _retry_after(headers: httpx.Headers) -> int | None:
    """Return the single integer ``Retry-After`` value, or ``None``."""
    values = headers.get_list("retry-after")
    if len(values) != 1:
        return None
    return parse_retry_after(values[0])


def _abort_before_dispatch_message(operation: ConversationOperationId) -> str:
    return f"The {operation} request exceeded the client deadline before it was sent."


def _abort_message(operation: ConversationOperationId, dispatched: bool) -> str:
    if dispatched:
        return (
            f"The {operation} request exceeded the client deadline; it may have been"
            " committed. Recover with the documented idempotent retry."
        )
    return f"The {operation} request exceeded the client deadline before a response."


def _network_message(operation: ConversationOperationId, dispatched: bool) -> str:
    if dispatched:
        return (
            f"The {operation} request did not receive a response; it may have been"
            " committed. Recover with the documented idempotent retry."
        )
    return f"The {operation} request did not receive a response."


def _incomplete_message(operation: ConversationOperationId, dispatched: bool) -> str:
    if dispatched:
        return (
            f"The {operation} request did not deliver a complete answer and its"
            " response stream could not be closed; it may have been committed."
            " Recover with the documented idempotent retry."
        )
    return (
        f"The {operation} request did not deliver a complete answer and its"
        " response stream could not be closed."
    )


def _redirect_message(operation: ConversationOperationId, dispatched: bool) -> str:
    if dispatched:
        return (
            f"The {operation} request was answered with a redirect, which the client"
            " refuses; it may have been committed. Recover with the documented"
            " idempotent retry."
        )
    return f"The {operation} request was answered with a redirect, which the client refuses."
