"""``teekirol-conversations-quickstart`` — the resumable installed quickstart.

One invocation advances an attempt through the documented partner flow, one
journaled step at a time: start the conversation, send one message, answer the
current challenge, then read a verified page. It never opens an adviser request
of its own; a handoff is reported only when the durable request already exists.
Every outbound state-changing call is preceded by a private, crash-safe journal
write, so an interrupted run is continued with ``--resume`` without ever
retransmitting a message body or a proof code.

The command line is closed. Exactly one of ``--state PATH`` (new work) or
``--resume PATH`` (continue the journal at PATH) is accepted, or one standalone
``--help``/``-h`` that needs neither standard input nor configuration. The origin,
credential and subject come from ``TEEKIROL_URL``, ``TEEKIROL_TOKEN`` and
``TEEKIROL_SUBJECT``. Message text and the proof code are read from protected
standard input, never from arguments, the environment or the journal.

Standard output carries only public conversation and receipt identifiers, status
slugs, verdicts and page counts. Prompts and fixed diagnostics go to standard
error. Piped input is never echoed and queued lines are kept for the next prompt;
at an interactive terminal only the proof prompt has echo disabled. Terminal
settings are restored on completion, end of input, error, a handled interrupt,
cancellation and the invocation deadline. A descriptor that cannot be watched, or
a terminal without the POSIX primitives to hide the proof, ends the invocation with
exit 1 instead of falling back to a read that could outlive the budget.

One monotonic 60-second budget covers the whole invocation: it starts when the
entry point is entered, so the argument and configuration checks, the journal lock,
journal validation and every flush spend it too, and every prompt, poll, sleep,
request and complete body read is limited to the time that is left. Read-only calls
repeat inside that budget with a doubling delay (250 ms up to 2 s) or the server's
``Retry-After``; a write is never repeated here.

Exit codes: 0 for help, a verified page that was read, or an adviser request that
was already open; 2 when fresh input or assisted recovery is required; 75 when the
answer was ambiguous or the work is paused and resumable; 1 for configuration,
journal, authorization or an unhandled failure.
"""

from __future__ import annotations

import asyncio
import errno
import os
import re
import stat
import sys
import time
import uuid
from dataclasses import dataclass, field
from typing import (
    Awaitable,
    Callable,
    Final,
    Literal,
    Mapping,
    Protocol,
    Sequence,
    TypeVar,
)

import httpx

from teekirol_conversations._terminal import (
    RESTORE_FAILED_MESSAGE,
    UNAVAILABLE_MESSAGE,
    ProtectedTerminal,
    TerminalUnavailable,
)
from teekirol_conversations.client import ConversationsClient
from teekirol_conversations.errors import ConversationsError
from teekirol_conversations.journal import (
    AttemptJournal,
    JournalError,
    JournalRecord,
    Phase,
)
from teekirol_conversations.models import (
    ConversationStart,
    ConversationState,
    MessageReceipt,
    VerificationOutcome,
)
from teekirol_conversations.validation import (
    DEFAULT_LIST_LIMIT,
    MAX_MESSAGE_TEXT_UTF16_UNITS,
    MAX_VERIFICATION_CODE_UTF16_UNITS,
    is_blank,
    require_origin,
    utf16_units,
)

EXIT_OK: Final = 0
EXIT_FAILURE: Final = 1
EXIT_INPUT: Final = 2
EXIT_RESUME: Final = 75

#: One monotonic budget for a whole invocation, including prompts and body reads.
INVOCATION_DEADLINE_SECONDS: Final = 60.0
#: Bounded read-only backoff: starts here and doubles up to the cap.
BACKOFF_START_SECONDS: Final = 0.25
BACKOFF_MAX_SECONDS: Final = 2.0
#: A short uppercase token is the only operating-system detail a diagnostic names.
_SYSTEM_CODE: Final = re.compile(r"\A[A-Z0-9_]{1,32}\Z")

#: Longest single read from standard input.
_INPUT_CHUNK: Final = 4_096

#: Longest admitted input line, in bytes, before the exact UTF-16 bound applies.
#: It is four bytes per admitted UTF-16 unit, so no line the documented limits
#: accept can ever reach it, and it keeps a stream without a newline bounded.
_MAX_LINE_BYTES: Final = 4 * MAX_MESSAGE_TEXT_UTF16_UNITS

#: The two accepted spellings of the one free argument.
_HELP: Final = ("--help", "-h")

#: The two modes, each of which consumes exactly one path.
_MODES: Final = ("--state", "--resume")

_INPUT_LIMIT_MESSAGE: Final = (
    "stopped: the supplied input exceeds the documented limit"
)
_INPUT_READ_MESSAGE: Final = "stopped: standard input cannot be read"
_INPUT_WATCH_MESSAGE: Final = "stopped: standard input cannot be watched"
_INPUT_OBSERVE_MESSAGE: Final = "stopped: standard input cannot be observed"
#: The two protected-input diagnostics are shared with the shipped example, so
#: neither can drift into revealing input, a descriptor or a system message.
_PROTECTED_MESSAGE: Final = UNAVAILABLE_MESSAGE
_RESTORE_MESSAGE: Final = RESTORE_FAILED_MESSAGE

_CallT = TypeVar("_CallT")

StatusSlug = Literal[
    "input-required",
    "intake-not-committed",
    "content-refused",
    "verification-unavailable",
    "assisted-recovery-required",
    "commit-unknown",
    "paused",
]

USAGE: Final = """usage: teekirol-conversations-quickstart --state PATH | --resume PATH

Run the Conversations quickstart against the origin in TEEKIROL_URL, with
TEEKIROL_TOKEN and TEEKIROL_SUBJECT, both read from the environment.

  --state PATH   start new work and create a private attempt journal at PATH
                 (exclusive creation, mode 0600)
  --resume PATH  continue the journal at PATH after an interruption

exit 0   a verified page was read, or an adviser request was already open
exit 2   fresh input or assisted recovery is required
exit 75  the response was ambiguous or work is paused; the state is resumable
exit 1   configuration, authorization or unexpected failure
"""

#: The fixed sentence for each status this module reports more than once. None of
#: them is built from caller input, an identifier or an operating-system message.
_DIAGNOSTICS: Final[dict[StatusSlug, str]] = {
    "input-required": (
        "fresh input is required: supply it on standard input and continue with"
        " --resume"
    ),
    "intake-not-committed": (
        "fresh message text and a new client message ID are required on --resume"
    ),
    "content-refused": "fresh message text is required on --resume",
    "verification-unavailable": (
        "assisted recovery required: no slot was taken for this submission; submit"
        " a fresh code on --resume"
    ),
}


class _Exit(Exception):
    """A deliberate termination with its documented exit code."""

    __slots__ = ("exit_code", "status", "diagnostic")

    def __init__(
        self,
        exit_code: int,
        status: StatusSlug | None = None,
        diagnostic: str | None = None,
    ) -> None:
        super().__init__(status or "exit")
        self.exit_code = exit_code
        self.status = status
        self.diagnostic = diagnostic

    def __repr__(self) -> str:
        return (
            f"_Exit(exit_code={self.exit_code!r}, status={self.status!r},"
            f" diagnostic={self.diagnostic!r})"
        )


class _Stream(Protocol):
    """The write side the quickstart needs from an output stream."""

    def write(self, text: str) -> object: ...

    def flush(self) -> object: ...


@dataclass(frozen=True, slots=True)
class _Settings:
    """The private configuration of one invocation.

    The origin, the credential and the subject stay out of the representation, so
    nothing can format any of them into a diagnostic.
    """

    origin: str = field(repr=False)
    token: str = field(repr=False)
    subject: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class _Command:
    mode: Literal["state", "resume"]
    path: str


# ---------------------------------------------------------------------- arguments


def parse_arguments(argv: Sequence[str]) -> _Command | None:
    """Parse the closed command line; ``None`` means help was requested.

    Exactly one ``--state PATH`` or ``--resume PATH`` pair is accepted, or one
    standalone ``--help``/``-h``. Help is never combined with anything else and
    trailing arguments are never ignored.
    """
    arguments = list(argv)
    if len(arguments) == 1 and arguments[0] in _HELP:
        return None
    if sum(1 for argument in arguments if argument in _MODES) > 1:
        raise _Exit(
            EXIT_FAILURE, None, "stopped: pass exactly one of --state or --resume"
        )
    if any(argument in _HELP for argument in arguments):
        raise _Exit(
            EXIT_FAILURE, None, "stopped: --help must be the only argument"
        )
    if len(arguments) != 2 or arguments[0] not in _MODES:
        raise _Exit(
            EXIT_FAILURE, None, "stopped: pass --state PATH or --resume PATH"
        )
    argument, path = arguments
    if not path or path.startswith("--"):
        raise _Exit(EXIT_FAILURE, None, f"stopped: {argument} needs a path")
    return _Command(mode="state" if argument == "--state" else "resume", path=path)


def require_settings(environ: Mapping[str, str]) -> _Settings:
    """Read the three named configuration variables and canonicalize the origin."""
    url = _require_variable(environ, "TEEKIROL_URL")
    token = _require_variable(environ, "TEEKIROL_TOKEN")
    subject = _require_variable(environ, "TEEKIROL_SUBJECT")
    return _Settings(origin=require_origin(url), token=token, subject=subject)


def _require_variable(environ: Mapping[str, str], name: str) -> str:
    value = environ.get(name)
    if not isinstance(value, str) or not value:
        raise _Exit(
            EXIT_FAILURE, None, f"stopped: {name} must be set in the environment"
        )
    return value


# ------------------------------------------------------------------------ input


class _LineReader:
    """Protected line input over one file descriptor.

    Reads are driven by the event loop on the descriptor itself: there is no
    worker thread and no blocking read, so a deadline, an interrupt or a
    cancellation always unwinds ``asyncio.run`` immediately.

    Every setup step fails closed. A descriptor that cannot be inspected, that
    cannot be switched to nonblocking, or that cannot be watched by this event
    loop ends the invocation with exit 1 instead of a potentially blocking read,
    so a pipe or a terminal can never outlive the budget. The descriptor's
    previous blocking setting is saved and restored rather than assumed.

    Complete lines that arrive ahead of the prompt asking for them stay buffered,
    so a queued fresh line is never lost between two prompts. The current line is
    bounded before it is decoded. Interactive proof input has echo disabled, its
    exact settings are kept until restoration succeeds, and the code is handed
    back only once that restoration is confirmed.

    That protection lives in the private :mod:`teekirol_conversations._terminal`
    module, which the shipped example uses too. Teardown can still repair the
    terminal after a failed or interrupted prompt, and a code that was read but
    not released stays discarded.
    """

    __slots__ = (
        "_blocking",
        "_buffer",
        "_closed",
        "_direct",
        "_eof",
        "_fd",
        "_stderr",
        "_terminal",
    )

    def __init__(self, fd: int, stderr: _Stream) -> None:
        self._fd = fd
        self._stderr = stderr
        self._buffer = bytearray()
        self._eof = False
        self._closed = False
        self._blocking: bool | None = None
        self._terminal = ProtectedTerminal(fd)
        try:
            self._direct = stat.S_ISREG(os.fstat(fd).st_mode)
        except OSError:
            raise _Exit(EXIT_FAILURE, None, _INPUT_OBSERVE_MESSAGE) from None

    def close(self) -> None:
        """Restore the descriptor and any terminal settings, once.

        Teardown is the second, separate and bounded repair attempt: it can put
        the terminal back after a failed or interrupted prompt, and it can never
        release input that the prompt did not release. It is repair only, so an
        ordinary fault there is not reported as an outcome, and the descriptor's
        previous blocking setting is restored even when the repair cannot finish.
        """
        if self._closed:
            return
        self._closed = True
        try:
            self._terminal.cleanup()
        except Exception:
            # One bounded repair that failed is not a new failure to report.
            pass
        finally:
            previous = self._blocking
            self._blocking = None
            if previous is not None:
                try:
                    os.set_blocking(self._fd, previous)
                except OSError:
                    pass

    async def read_text(self) -> str | None:
        """One fresh message text line, or ``None`` when none was supplied."""
        line = await self._read_line("message text: ")
        return _accept(line, MAX_MESSAGE_TEXT_UTF16_UNITS)

    async def read_code(self) -> str | None:
        """One fresh proof line read without echo, or ``None`` when absent.

        The line is classified *before* the restoration is judged, so end of
        input, a blank line and an over-long line keep their documented outcomes
        and a failed restoration can only ever discard a code that would
        otherwise have been returned. A setup failure is reported before anything
        is read, and a read that fails, is interrupted or is cancelled keeps its
        own outcome: the bounded repair attempt cannot replace it, and no code
        leaves this method. The confirmation runs on every path, so a setup call
        that failed after changing the attributes is put back too, and teardown
        keeps its own separate and bounded repair.
        """
        prompt = "verification code (not echoed): "
        if not _is_terminal(self._fd):
            # Piped input is never echoed, so it needs no terminal control.
            return _accept(
                await self._read_line(prompt), MAX_VERIFICATION_CODE_UTF16_UNITS
            )
        accepted: str | None = None
        confirmed = False
        try:
            try:
                self._terminal.hide()
                accepted = _accept(
                    await self._read_line(prompt), MAX_VERIFICATION_CODE_UTF16_UNITS
                )
            finally:
                # The confirmation runs on every path: a setup call that failed
                # after changing the attributes, end of input, a read fault and
                # task cancellation all reach it, so a partially changed terminal
                # is repaired before anything else is decided. Teardown keeps its
                # own bounded repair, and nothing here can release a code.
                confirmed = self._terminal.restore()
        except TerminalUnavailable:
            raise _Exit(EXIT_FAILURE, None, _PROTECTED_MESSAGE) from None
        if accepted is None:
            # End of input or a blank line already asks for fresh input, and a
            # repair that failed here cannot turn that into a terminal failure.
            return None
        if not confirmed:
            raise _Exit(EXIT_FAILURE, None, _RESTORE_MESSAGE)
        return accepted

    # ------------------------------------------------------------------ private

    async def _read_line(self, prompt: str) -> str | None:
        self._stderr.write(prompt)
        self._stderr.flush()
        while True:
            newline = self._buffer.find(b"\n")
            if newline >= 0:
                if newline > _MAX_LINE_BYTES:
                    raise _Exit(EXIT_FAILURE, None, _INPUT_LIMIT_MESSAGE)
                line = bytes(self._buffer[:newline])
                del self._buffer[: newline + 1]
                return self._decode(line)
            if len(self._buffer) > _MAX_LINE_BYTES:
                raise _Exit(EXIT_FAILURE, None, _INPUT_LIMIT_MESSAGE)
            if self._eof:
                if not self._buffer:
                    return None
                line = bytes(self._buffer)
                self._buffer.clear()
                return self._decode(line)
            chunk = await self._read_chunk()
            if chunk:
                self._buffer.extend(chunk)
            else:
                self._eof = True

    def _decode(self, line: bytes) -> str:
        if line.endswith(b"\r"):
            line = line[:-1]
        try:
            return line.decode("utf-8")
        except UnicodeDecodeError:
            raise _Exit(
                EXIT_FAILURE, None, "stopped: the supplied input is not valid UTF-8"
            ) from None

    async def _read_chunk(self) -> bytes:
        if self._direct:
            # A regular-file redirect never blocks, so it needs no reader.
            return self._read_once()
        if self._blocking is None:
            try:
                previous = os.get_blocking(self._fd)
                os.set_blocking(self._fd, False)
            except (OSError, ValueError):
                raise _Exit(EXIT_FAILURE, None, _INPUT_WATCH_MESSAGE) from None
            self._blocking = previous
        loop = asyncio.get_running_loop()
        ready: asyncio.Future[bytes] = loop.create_future()

        def on_readable() -> None:
            if ready.done():
                return
            try:
                chunk = os.read(self._fd, _INPUT_CHUNK)
            except BlockingIOError:
                return
            except OSError:
                ready.set_exception(_Exit(EXIT_FAILURE, None, _INPUT_READ_MESSAGE))
                return
            ready.set_result(chunk)

        try:
            loop.add_reader(self._fd, on_readable)
        except (NotImplementedError, OSError, ValueError):
            raise _Exit(EXIT_FAILURE, None, _INPUT_WATCH_MESSAGE) from None
        try:
            return await ready
        finally:
            loop.remove_reader(self._fd)

    def _read_once(self) -> bytes:
        try:
            return os.read(self._fd, _INPUT_CHUNK)
        except BlockingIOError:
            return b""
        except OSError:
            raise _Exit(EXIT_FAILURE, None, _INPUT_READ_MESSAGE) from None


def _accept(line: str | None, limit: int) -> str | None:
    """Apply the documented bound and then the blank test, in that order."""
    if line is None:
        return None
    if utf16_units(line) > limit:
        raise _Exit(EXIT_FAILURE, None, _INPUT_LIMIT_MESSAGE)
    return None if is_blank(line) else line


def _is_terminal(fd: int) -> bool:
    try:
        return os.isatty(fd)
    except OSError:
        return False


# ----------------------------------------------------------------------- budget


class _Budget:
    """One monotonic invocation budget shared by every wait and request.

    It starts when the entry point is entered, so synchronous durable setup
    before the event loop — argument and configuration validation, the journal
    lock, validation and every flush — spends the same budget as a prompt or a
    request. Nothing below can replenish it.
    """

    __slots__ = ("_limit", "_started")

    def __init__(self, limit: float, started: float) -> None:
        self._limit = limit
        self._started = started

    def remaining(self) -> float:
        return max(0.0, self._limit - (time.monotonic() - self._started))

    def expired(self) -> bool:
        return self.remaining() <= 0.0


class _Backoff:
    """Bounded doubling delay between polls of an unsettled state."""

    __slots__ = ("_delay",)

    def __init__(self) -> None:
        self._delay = BACKOFF_START_SECONDS

    def next(self) -> float:
        value = self._delay
        self._delay = min(value * 2, BACKOFF_MAX_SECONDS)
        return value


class _Paused:
    """The sentinel that asks the read loop for the ordinary backoff delay."""

    __slots__ = ()


BACKOFF: Final = _Paused()


# ---------------------------------------------------------------------- runtime


class _Run:
    """The journaled flow of one invocation."""

    def __init__(
        self,
        client: ConversationsClient,
        journal_file: AttemptJournal,
        record: JournalRecord,
        streams: tuple[_Stream, _Stream],
        reader: _LineReader,
        budget: _Budget,
    ) -> None:
        self._client = client
        self._journal_file = journal_file
        self._journal = record
        self._stdout, self._stderr = streams
        self._reader = reader
        self._budget = budget
        self._backoff = _Backoff()
        self._write_in_flight = False

    async def execute(self, mode: Literal["state", "resume"]) -> int:
        if mode == "state":
            self._journal_file.create(self._journal)
        elif self._journal.c is not None:
            self._report(f"conversation {self._journal.c}")
        phase: Phase = self._journal.phase
        while True:
            if self._budget.expired():
                raise self.pause_for_budget()
            phase = await self._step(phase)

    # ------------------------------------------------------------------- steps

    async def _step(self, phase: Phase) -> Phase:
        if phase == "start":
            return await self._step_start()
        if phase == "send":
            return await self._step_send()
        if phase == "proof":
            return await self._step_proof()
        return await self._step_read()

    async def _step_start(self) -> Phase:
        started = await self._start()
        self._journal = self._journal.transition(
            c=started.conversation_id, phase="read"
        )
        await self._save()
        self._report(f"conversation {started.conversation_id}")
        return "read"

    async def _step_send(self) -> Phase:
        receipt = await self._retry_message()
        self._report_receipt(receipt)
        self._journal = self._journal.transition(phase="read")
        await self._save()
        return "read"

    async def _step_proof(self) -> Phase:
        challenge_id = self._require("h")
        submission_id = self._require("s")
        conversation_id = self._require("c")
        try:
            verdict = await self._write(
                lambda: self._client.retry_verification(
                    conversation_id=conversation_id,
                    challenge_id=challenge_id,
                    submission_id=submission_id,
                )
            )
        except ConversationsError as error:
            if error.code != "verification_unavailable":
                raise
            state = await self._get_state()
            await self._clear_proof()
            if state.verification_state == "answerable" and state.challenge:
                return await self._begin_proof(state)
            raise _Exit(
                EXIT_INPUT,
                "assisted-recovery-required",
                "assisted recovery required: no challenge is answerable; submit a"
                " fresh code on --resume",
            ) from None
        return await self._settle(verdict.outcome)

    async def _step_read(self) -> Phase:
        if self._journal.m is None:
            text = await self._require_input(self._reader.read_text)
            client_message_id = str(uuid.uuid4())
            self._journal = self._journal.transition(m=client_message_id, phase="send")
            await self._save()
            receipt = await self._send_fresh(text, client_message_id)
            self._report_receipt(receipt)
            self._journal = self._journal.transition(phase="read")
            await self._save()
            return "read"
        state = await self._get_state()
        following = await self._decide(state)
        if following is not None:
            return following
        await self._wait(BACKOFF)
        return "read"

    async def _decide(self, state: ConversationState) -> Phase | None:
        status = state.handoff.status if state.handoff is not None else None
        if status in {"requested", "accepted"}:
            self._report(f"handoff {status}")
            raise _Exit(EXIT_OK)
        if status in {"completed", "cancelled"}:
            raise _Exit(
                EXIT_INPUT,
                "assisted-recovery-required",
                "assisted recovery required: the adviser request is closed",
            )
        if state.verification_state == "answerable" and state.challenge is not None:
            return await self._begin_proof(state)
        if state.access == "verified" and state.verification_state != "checking":
            await self._read_verified_page()
            raise _Exit(EXIT_OK)
        if state.verification_state in {"locked", "expired", "unavailable"}:
            raise _Exit(
                EXIT_INPUT,
                "assisted-recovery-required",
                "assisted recovery required: the challenge is closed and no new"
                " challenge is issued",
            )
        return None

    # ----------------------------------------------------------- state changes

    async def _start(self) -> ConversationStart:
        try:
            return await self._write(
                lambda: self._client.start_conversation(
                    idempotency_key=self._journal.k
                )
            )
        except ConversationsError as error:
            if error.code == "replay_unavailable":
                raise _Exit(
                    EXIT_INPUT,
                    "assisted-recovery-required",
                    "restart required: the start key is spent; use a new --state path",
                ) from None
            if _start_unsettled(error):
                raise _Exit(
                    EXIT_RESUME,
                    "commit-unknown",
                    "paused: the start was not acknowledged; --resume repeats the"
                    " same start key",
                ) from None
            raise

    async def _send_fresh(self, text: str, client_message_id: str) -> MessageReceipt:
        conversation_id = self._require("c")
        try:
            return await self._write(
                lambda: self._client.send_message(
                    conversation_id=conversation_id,
                    client_message_id=client_message_id,
                    text=text,
                )
            )
        except ConversationsError as error:
            raise await self._translate_send(error) from None

    async def _retry_message(self) -> MessageReceipt:
        conversation_id = self._require("c")
        client_message_id = self._require("m")
        try:
            return await self._write(
                lambda: self._client.retry_message(
                    conversation_id=conversation_id,
                    client_message_id=client_message_id,
                )
            )
        except ConversationsError as error:
            raise await self._translate_send(error) from None

    async def _begin_proof(self, state: ConversationState) -> Phase:
        challenge = state.challenge
        if challenge is None:
            raise _Exit(
                EXIT_INPUT,
                "input-required",
                "fresh input is required: no challenge is answerable",
            )
        conversation_id = self._require("c")
        self._journal = self._journal.transition(
            h=challenge.challenge_id, s=str(uuid.uuid4()), phase="proof"
        )
        await self._save()
        code = await self._require_input(self._reader.read_code)
        # The restoration above is synchronous, so the budget can have crossed
        # its deadline without another suspension. Nothing has been dispatched
        # yet, so that is a plain pause: the code is dropped and no ambiguity is
        # claimed for work that never started.
        if self._budget.expired():
            raise self.pause_for_budget()
        try:
            verdict = await self._write(
                lambda: self._client.submit_verification(
                    conversation_id=conversation_id,
                    challenge_id=self._require("h"),
                    submission_id=self._require("s"),
                    code=code,
                )
            )
        except ConversationsError as error:
            if error.code != "verification_unavailable":
                raise
            await self._get_state()
            await self._clear_proof()
            raise _Exit(
                EXIT_INPUT,
                "verification-unavailable",
                "assisted recovery required: no slot was taken for this submission;"
                " submit a fresh code on --resume",
            ) from None
        return await self._settle(verdict.outcome)

    async def _settle(self, outcome: VerificationOutcome) -> Phase:
        self._journal = self._journal.transition(h=None, s=None, phase="read")
        await self._save()
        self._report(f"verification {outcome}")
        return "read"

    async def _clear_proof(self) -> None:
        self._journal = self._journal.transition(h=None, s=None, phase="read")
        await self._save()

    async def _read_verified_page(self) -> None:
        conversation_id = self._require("c")
        page = await self._read(
            lambda: self._client.list_messages(
                conversation_id=conversation_id, limit=DEFAULT_LIST_LIMIT
            )
        )
        more = "" if page.next_cursor is None else " more"
        self._report(f"messages {len(page.messages)}{more}")

    # ------------------------------------------------------------- reads & waits

    async def _get_state(self) -> ConversationState:
        conversation_id = self._require("c")
        return await self._read(
            lambda: self._client.get_conversation(conversation_id=conversation_id)
        )

    async def _read(
        self, call: Callable[[], Awaitable[_CallT]]
    ) -> _CallT:
        """One read-only call, repeated inside the budget while that is safe."""
        while True:
            if self._budget.expired():
                raise self.pause_for_budget()
            try:
                return await self._bounded(call)
            except ConversationsError as error:
                delay = _read_retry_delay(error)
                if delay is None:
                    raise
                if not await self._wait(delay):
                    raise self.pause_for_budget() from None

    async def _write(
        self, call: Callable[[], Awaitable[_CallT]]
    ) -> _CallT:
        """One state-changing call: exactly one transport attempt.

        The attempt boundary is marked only once the call itself begins, so a
        budget that is already spent before it starts is a plain pause and never
        an unknown commit. After that, the boundary stays set for the rest of the
        invocation when the attempt is cancelled or ended by the budget: a write
        that was started and never answered may have been committed, so even a
        later expiry reports an unknown commit. Only a typed verdict, including a
        definitive refusal, settles the question.
        """
        remaining = self._budget.remaining()
        if remaining <= 0.0:
            raise self.pause_for_budget()
        try:
            async with asyncio.timeout(remaining):
                self._write_in_flight = True
                result = await call()
        except ConversationsError:
            self._write_in_flight = False
            raise
        except TimeoutError:
            raise self.pause_for_budget() from None
        self._write_in_flight = False
        return result

    async def _bounded(
        self, call: Callable[[], Awaitable[_CallT]]
    ) -> _CallT:
        remaining = self._budget.remaining()
        if remaining <= 0.0:
            raise self.pause_for_budget()
        try:
            async with asyncio.timeout(remaining):
                return await call()
        except TimeoutError:
            raise self.pause_for_budget() from None

    async def _wait(self, delay: float | _Paused) -> bool:
        requested = self._backoff.next() if isinstance(delay, _Paused) else delay
        slice_seconds = min(requested, self._budget.remaining())
        if slice_seconds > 0.0:
            await asyncio.sleep(slice_seconds)
        return not self._budget.expired()

    # ------------------------------------------------------------------ helpers

    def pause_for_budget(self) -> _Exit:
        if self._write_in_flight:
            return _Exit(
                EXIT_RESUME,
                "commit-unknown",
                "paused: the 60-second invocation budget expired during a write;"
                " --resume continues",
            )
        return _Exit(
            EXIT_RESUME,
            "paused",
            "paused: the 60-second invocation budget expired; --resume continues",
        )

    async def _require_input(
        self, read: Callable[[], Awaitable[str | None]]
    ) -> str:
        value = await read()
        if value is None:
            raise _Exit(EXIT_INPUT, "input-required", _DIAGNOSTICS["input-required"])
        return value

    async def _save(self) -> None:
        self._journal_file.publish(self._journal)

    def _require(self, identifier: Literal["c", "m", "h", "s"]) -> str:
        value: str | None = getattr(self._journal, identifier)
        if value is None:
            raise _Exit(
                EXIT_FAILURE, None, f"stopped: the journal has no {identifier}"
            )
        return value

    def _report(self, line: str) -> None:
        self._stdout.write(f"{line}\n")
        self._stdout.flush()

    def _report_receipt(self, receipt: MessageReceipt) -> None:
        self._report(f"receipt {receipt.message_id} {receipt.status}")

    async def _translate_send(self, error: ConversationsError) -> _Exit:
        """Retire a definitively unadmitted message only after a state check."""
        if error.code in {"intake_not_committed", "content_refused"}:
            await self._get_state()
            self._journal = self._journal.transition(m=None, phase="read")
            await self._save()
            if error.code == "intake_not_committed":
                return _Exit(
                    EXIT_INPUT,
                    "intake-not-committed",
                    _DIAGNOSTICS["intake-not-committed"],
                )
            return _Exit(EXIT_INPUT, "content-refused", _DIAGNOSTICS["content-refused"])
        if error.code == "message_conflict":
            return _Exit(
                EXIT_FAILURE,
                None,
                "stopped: the client message ID is bound to different text",
            )
        return translate(error)


# ----------------------------------------------------------------- exit mapping


def translate(error: ConversationsError) -> _Exit:
    """Map one typed SDK failure to its documented exit."""
    where = error.operation or "client"
    detail = f"stopped: {where} status={error.status} code={error.code}"
    if error.commit_unknown:
        return _Exit(
            EXIT_RESUME,
            "commit-unknown",
            f"paused: {where} commit unknown; --resume retries without a body",
        )
    if error.code == "temporarily_unavailable":
        return _Exit(
            EXIT_RESUME,
            "paused",
            "paused: the service is temporarily unavailable; --resume continues",
        )
    if error.code == "turn_pending":
        return _Exit(
            EXIT_RESUME,
            "paused",
            "paused: another turn occupies the conversation; --resume continues",
        )
    if error.code == "aborted":
        return _Exit(
            EXIT_RESUME,
            "commit-unknown",
            "paused: the 60-second invocation budget expired; --resume continues",
        )
    if error.code == "verification_unavailable":
        return _Exit(
            EXIT_INPUT,
            "verification-unavailable",
            _DIAGNOSTICS["verification-unavailable"],
        )
    if error.code == "verification_required":
        return _Exit(
            EXIT_INPUT,
            "assisted-recovery-required",
            "assisted recovery required: protected access is not available",
        )
    if error.code == "handoff_closed":
        return _Exit(
            EXIT_INPUT,
            "assisted-recovery-required",
            "assisted recovery required: the adviser request is closed",
        )
    if error.code == "payload_too_large":
        return _Exit(
            EXIT_INPUT,
            "input-required",
            "fresh input is required: the message is longer than the service accepts",
        )
    return _Exit(EXIT_FAILURE, None, detail)


def _start_unsettled(error: ConversationsError) -> bool:
    """True when repeating the identical start key is the documented recovery."""
    if error.commit_unknown:
        return True
    return error.code in {
        "temporarily_unavailable",
        "network_error",
        "rate_limited",
        "turn_pending",
        "aborted",
    }


def _read_retry_delay(error: ConversationsError) -> float | _Paused | None:
    """The delay for a read-only retry, or ``None`` when it must not be retried."""
    if error.code == "rate_limited":
        seconds = error.retry_after_seconds
        return float(1 if seconds is None else seconds)
    if error.code == "temporarily_unavailable":
        if error.retry_after_seconds is None:
            return BACKOFF
        return float(error.retry_after_seconds)
    if error.code == "network_error":
        return BACKOFF
    return None


def _bounded_system_code(error: BaseException) -> str:
    """A short uppercase token for an operating-system failure, or the empty string."""
    code = getattr(error, "errno", None)
    if not isinstance(code, int):
        return ""
    name = errno.errorcode.get(code)
    if not isinstance(name, str) or not name or len(name) > 32:
        return ""
    if not _SYSTEM_CODE.fullmatch(name):
        return ""
    return f" ({name})"


def _emit(exit_: _Exit, stdout: _Stream, stderr: _Stream) -> None:
    if exit_.status is not None:
        stdout.write(f"status {exit_.status}\n")
        stdout.flush()
    if exit_.diagnostic is not None:
        stderr.write(f"{exit_.diagnostic}\n")
        stderr.flush()


# ------------------------------------------------------------------ entry points


def main(argv: Sequence[str] | None = None) -> int:
    """The installed console entry point."""
    arguments = list(sys.argv[1:]) if argv is None else list(argv)
    return run_cli(argv=arguments)


def run_cli(
    *,
    argv: Sequence[str],
    environ: Mapping[str, str] | None = None,
    stdin_fd: int | None = None,
    stdout: _Stream | None = None,
    stderr: _Stream | None = None,
    _transport: httpx.AsyncBaseTransport | None = None,
    _deadline_seconds: float | None = None,
) -> int:
    """Run one invocation and return its exit code.

    The packaged executable calls this with no optional values, which means the
    process streams and the real 60-second budget. The trailing underscore
    keywords exist only so ordinary tests can drive the same code path with a
    scripted transport or a short budget; they change nothing about the closed
    command line, the trust boundary or the journal.

    The one monotonic budget of the invocation starts here, so it is spent by the
    argument and configuration checks, the journal lock, journal validation and
    every flush before the event loop begins. ``--help`` needs neither standard
    input nor configuration and returns before either is touched.
    """
    started = time.monotonic()
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr
    journal_file: AttemptJournal | None = None
    reader: _LineReader | None = None
    try:
        command = parse_arguments(argv)
        if command is None:
            err.write(USAGE)
            err.flush()
            return EXIT_OK
        environment = os.environ if environ is None else environ
        limit = (
            INVOCATION_DEADLINE_SECONDS
            if _deadline_seconds is None
            else _deadline_seconds
        )
        budget = _Budget(limit, started)
        settings = require_settings(environment)
        client = _build_client(settings, limit, _transport)
        descriptor = _input_descriptor(stdin_fd)
        reader = _LineReader(descriptor, err)
        journal_file = AttemptJournal.acquire(command.path)
        if command.mode == "resume":
            record = journal_file.read(settings.origin)
        else:
            record = JournalRecord(
                origin=settings.origin, phase="start", k=str(uuid.uuid4())
            )
        return asyncio.run(
            _invoke(
                client,
                journal_file,
                record,
                (out, err),
                reader,
                command.mode,
                budget,
            )
        )
    except _Exit as failure:
        _emit(failure, out, err)
        return failure.exit_code
    except JournalError as error:
        _emit(_Exit(EXIT_FAILURE, None, f"stopped: {error.reason}"), out, err)
        return EXIT_FAILURE
    except ConversationsError as error:
        verdict = translate(error)
        _emit(verdict, out, err)
        return verdict.exit_code
    except KeyboardInterrupt:
        err.write("stopped: interrupted\n")
        err.flush()
        return EXIT_FAILURE
    except OSError as error:
        system = _Exit(
            EXIT_FAILURE,
            None,
            f"stopped: unexpected failure{_bounded_system_code(error)}",
        )
        _emit(system, out, err)
        return system.exit_code
    except Exception:
        _emit(_Exit(EXIT_FAILURE, None, "stopped: unexpected failure"), out, err)
        return EXIT_FAILURE
    finally:
        # The attempt lock is released even when terminal teardown is interrupted,
        # so a second process is never locked out by a repair that cannot finish.
        try:
            if reader is not None:
                reader.close()
        finally:
            if journal_file is not None:
                journal_file.close()


def _input_descriptor(stdin_fd: int | None) -> int:
    """The one descriptor every prompt reads, or a bounded failure."""
    if stdin_fd is not None:
        return stdin_fd
    try:
        return sys.stdin.fileno()
    except (AttributeError, ValueError, OSError):
        raise _Exit(
            EXIT_FAILURE, None, "stopped: standard input is not available"
        ) from None


def _build_client(
    settings: _Settings,
    limit: float,
    transport: httpx.AsyncBaseTransport | None,
) -> ConversationsClient:
    if transport is None:
        return ConversationsClient(
            base_url=settings.origin,
            token=settings.token,
            subject=settings.subject,
            timeout=limit,
        )
    return ConversationsClient(
        base_url=settings.origin,
        token=settings.token,
        subject=settings.subject,
        timeout=limit,
        _transport=transport,
    )


async def _invoke(
    client: ConversationsClient,
    journal_file: AttemptJournal,
    record: JournalRecord,
    streams: tuple[_Stream, _Stream],
    reader: _LineReader,
    mode: Literal["state", "resume"],
    budget: _Budget,
) -> int:
    """Enter the client under the budget that is left and run the journaled flow.

    The outer timeout is the remainder of the invocation budget, not a fresh one:
    synchronous durable setup that already spent it ends here with the same
    paused diagnostic and the same stored identifiers.
    """
    run = _Run(client, journal_file, record, streams, reader, budget)
    remaining = budget.remaining()
    if remaining <= 0.0:
        raise run.pause_for_budget()
    try:
        async with asyncio.timeout(remaining):
            async with client:
                return await run.execute(mode)
    except TimeoutError:
        raise run.pause_for_budget() from None


__all__ = ["main", "run_cli", "parse_arguments", "require_settings", "translate"]
