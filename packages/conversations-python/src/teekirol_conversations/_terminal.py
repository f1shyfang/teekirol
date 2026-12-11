"""Private terminal protection for one protected proof prompt.

The quickstart and the shipped example both read a proof code without echo, so
both need the same three-step protocol: save the exact settings, hide the code,
and give the code back to the caller only once the saved settings are confirmed
restored. Keeping that protocol in one private module is what stops the console
and the example from drifting apart. This module is package data, not public API,
and nothing here formats a descriptor, an operating-system message or any input.

Both executables also read their lines the same way, so the one reader lives here
too: :class:`LineReader` reads complete lines from a file descriptor that the
event loop watches, so no prompt ever blocks the loop. That is what lets one
interrupt, an expired budget or a cancellation unwind ``asyncio.run`` immediately
instead of waiting for a synchronous ``readline`` to return, and it is why a line
typed ahead is kept for the next prompt instead of being lost. The rules it
implements:

* setup fails closed: a descriptor that cannot be inspected, cannot be switched to
  nonblocking, or cannot be watched ends the read with one fixed diagnostic;
* the previous blocking setting is saved and restored, never assumed, and the
  readiness watcher is removed on every path including cancellation;
* the current line is bounded before it is decoded, and a fixed diagnostic names
  no descriptor, no operating-system message and no input;
* complete lines are buffered in arrival order, so a queued line survives across
  two prompts of the same reader.

The proof protocol's rules:

* the snapshot stays saved until a ``tcsetattr`` call really succeeds, so an
  exception raised *after* the attributes changed can still be repaired;
* a call interrupted by a signal is repeated a bounded number of times, and any
  other failure ends that step;
* :meth:`ProtectedTerminal.hide` never reads, so a setup failure is reported
  before any protected input is consumed;
* :meth:`ProtectedTerminal.restore` is the confirmation a caller needs before it
  may use what it just read;
* :meth:`ProtectedTerminal.cleanup` is a separate bounded repair used by teardown.
  It can put the terminal back, and it can never make a discarded code usable.

An interrupted ``tcsetattr`` reaches Python in two shapes, and both are retried.
A POSIX call interrupted by a signal raises the built-in :class:`InterruptedError`.
A libc terminal call raises :class:`termios.error`, which is *not* an
``OSError`` subclass and stores its number in ``args[0]``, so it has no
``errno`` attribute to read. Nothing else is repeated.
"""

from __future__ import annotations

import asyncio
import errno
import os
import stat
from typing import Any, Final, Protocol, Sequence

try:  # pragma: no cover - the guarded import only matters off POSIX terminals
    import termios
except ImportError:  # pragma: no cover - no POSIX terminal primitives here
    termios = None  # type: ignore[assignment]

#: Echo could not be disabled, so no protected read may begin.
UNAVAILABLE_MESSAGE: Final = (
    "stopped: protected input is not available on this terminal"
)
#: The code was read but the terminal is not confirmed restored, so it is dropped.
RESTORE_FAILED_MESSAGE: Final = (
    "stopped: the terminal could not be restored, so the proof was discarded"
)
#: The descriptor cannot be inspected, switched to nonblocking, or watched.
OBSERVE_MESSAGE: Final = "stopped: standard input cannot be observed"
WATCH_MESSAGE: Final = "stopped: standard input cannot be watched"
#: The descriptor could not be read, or the line cannot be decoded or bounded.
READ_MESSAGE: Final = "stopped: standard input cannot be read"
LIMIT_MESSAGE: Final = "stopped: the supplied input exceeds the documented limit"
ENCODING_MESSAGE: Final = "stopped: the supplied input is not valid UTF-8"

#: The longest single read from one descriptor.
CHUNK_BYTES: Final = 4_096

#: How many times one call interrupted by a signal is repeated before it fails.
RETRY_LIMIT: Final = 8

#: The failures one terminal call can report: the OS numbers, and the native
#: ``termios`` exception, which is a plain ``Exception`` and must be listed.
_ERRORS: Final = (OSError, ValueError) + (
    (termios.error,) if termios is not None else ()
)

#: The one number that is worth repeating: the call was interrupted, not refused.
_INTERRUPTED: Final = errno.EINTR


class TerminalUnavailable(Exception):
    """Echo could not be disabled, so no protected read may begin."""


def _interrupted(error: BaseException) -> bool:
    """True only for a call interrupted by a signal, in every native shape."""
    if isinstance(error, InterruptedError):
        return True
    number = getattr(error, "errno", None)
    if number is None and termios is not None and isinstance(error, termios.error):
        # The native terminal exception is a plain ``Exception`` and keeps its
        # number in ``args[0]``; it has no ``errno`` attribute at all.
        args = error.args
        number = args[0] if args else None
    return number == _INTERRUPTED


class ProtectedTerminal:
    """The saved terminal settings of one descriptor and their two outcomes."""

    __slots__ = ("_descriptor", "_saved")

    def __init__(self, descriptor: int) -> None:
        self._descriptor = descriptor
        self._saved: list[Any] | None = None

    def hide(self) -> None:
        """Disable echo while keeping the exact settings, or refuse to read."""
        if termios is None:
            raise TerminalUnavailable()
        current = self._read()
        if current is None:
            raise TerminalUnavailable()
        self._saved = current
        hidden = list(current)
        hidden[3] &= ~termios.ECHO
        if not self._write(hidden):
            # The attributes may have changed even though the call failed, so the
            # snapshot stays saved: teardown can still repair, but nothing reads.
            raise TerminalUnavailable()

    def restore(self) -> bool:
        """Confirm the saved settings; ``True`` only when a call succeeded."""
        saved = self._saved
        if saved is None:
            return True
        if not self._write(saved):
            return False
        self._saved = None
        return True

    def cleanup(self) -> bool:
        """The separate bounded repair teardown uses; it can never enable a read."""
        return self.restore()

    def _read(self) -> list[Any] | None:
        """One bounded ``tcgetattr``, or ``None`` when the settings are unknown."""
        if termios is None:  # pragma: no cover - guarded by the only caller
            return None
        for _ in range(RETRY_LIMIT):
            try:
                return list(termios.tcgetattr(self._descriptor))
            except _ERRORS as error:  # noqa: PERF203 - one call, bounded retries
                if not _interrupted(error):
                    return None
        return None

    def _write(self, attributes: Sequence[Any]) -> bool:
        """One bounded ``tcsetattr``: only an interrupted call is repeated."""
        if termios is None:  # pragma: no cover - guarded by every caller
            return False
        for _ in range(RETRY_LIMIT):
            try:
                termios.tcsetattr(
                    self._descriptor, termios.TCSANOW, list(attributes)
                )
            except _ERRORS as error:  # noqa: PERF203 - one call, bounded retries
                if not _interrupted(error):
                    return False
            else:
                return True
        return False


class _Writer(Protocol):
    """The write side one prompt needs from an output stream."""

    def write(self, text: str) -> object: ...

    def flush(self) -> object: ...


class InputUnavailable(Exception):
    """One line could not be read; ``reason`` is one of the fixed diagnostics.

    The sentence is a module constant, so nothing here can ever carry a
    descriptor, an operating-system message, a path or an input line upward.
    """

    __slots__ = ("reason",)

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class LineReader:
    """Bounded line input over one descriptor, driven by the running event loop.

    Reads are driven by the event loop on the descriptor itself: there is no
    worker thread and no blocking read, so a deadline, an interrupt or a
    cancellation always unwinds ``asyncio.run`` immediately.

    Every setup step fails closed. A descriptor that cannot be inspected, that
    cannot be switched to nonblocking, or that cannot be watched by this event
    loop ends the read with one fixed diagnostic instead of a potentially
    blocking read, so a pipe or a terminal can never outlive the budget. The
    descriptor's previous blocking setting is saved and restored rather than
    assumed, and the readiness watcher is removed on every path, including a
    cancelled read.

    Complete lines that arrive ahead of the prompt asking for them stay buffered,
    so a line typed ahead is never lost between two prompts of the same reader.
    The current line is bounded before it is decoded.
    """

    __slots__ = (
        "_blocking",
        "_buffer",
        "_closed",
        "_direct",
        "_eof",
        "_fd",
        "_limit",
        "_stream",
    )

    def __init__(self, descriptor: int, stream: _Writer, limit: int) -> None:
        self._fd = descriptor
        self._stream = stream
        self._limit = limit
        self._buffer = bytearray()
        self._eof = False
        self._closed = False
        self._blocking: bool | None = None
        try:
            self._direct = stat.S_ISREG(os.fstat(descriptor).st_mode)
        except OSError:
            raise InputUnavailable(OBSERVE_MESSAGE) from None

    def close(self) -> None:
        """Restore the descriptor's previous blocking setting, once.

        Teardown is safe outside the running loop: the readiness watcher is
        removed on the read path itself, so only the blocking setting is left,
        and it is put back even when that call fails.
        """
        if self._closed:
            return
        self._closed = True
        previous = self._blocking
        self._blocking = None
        if previous is None:
            return
        try:
            os.set_blocking(self._fd, previous)
        except OSError:
            pass

    async def read_line(self, prompt: str) -> str | None:
        """One complete line without its terminator, or ``None`` at end of input."""
        self._stream.write(prompt)
        self._stream.flush()
        while True:
            newline = self._buffer.find(b"\n")
            if newline >= 0:
                if newline > self._limit:
                    raise InputUnavailable(LIMIT_MESSAGE)
                line = bytes(self._buffer[:newline])
                del self._buffer[: newline + 1]
                return self._decode(line)
            if len(self._buffer) > self._limit:
                raise InputUnavailable(LIMIT_MESSAGE)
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

    # ------------------------------------------------------------------ private

    def _decode(self, line: bytes) -> str:
        if line.endswith(b"\r"):
            line = line[:-1]
        try:
            return line.decode("utf-8")
        except UnicodeDecodeError:
            raise InputUnavailable(ENCODING_MESSAGE) from None

    async def _read_chunk(self) -> bytes:
        if self._direct:
            # A regular-file redirect never blocks, so it needs no reader.
            return self._read_once()
        if self._blocking is None:
            try:
                previous = os.get_blocking(self._fd)
                os.set_blocking(self._fd, False)
            except (OSError, ValueError):
                raise InputUnavailable(WATCH_MESSAGE) from None
            self._blocking = previous
        loop = asyncio.get_running_loop()
        ready: asyncio.Future[bytes] = loop.create_future()

        def on_readable() -> None:
            if ready.done():
                return
            try:
                chunk = os.read(self._fd, CHUNK_BYTES)
            except BlockingIOError:
                return
            except OSError:
                ready.set_exception(InputUnavailable(READ_MESSAGE))
                return
            ready.set_result(chunk)

        try:
            loop.add_reader(self._fd, on_readable)
        except (NotImplementedError, OSError, ValueError):
            raise InputUnavailable(WATCH_MESSAGE) from None
        try:
            return await ready
        finally:
            # The watcher is removed on every path: a completed read, a failed
            # one, end of input, a cancelled task and a signal that unwinds the
            # coroutine all leave the descriptor unwatched.
            loop.remove_reader(self._fd)

    def _read_once(self) -> bytes:
        try:
            return os.read(self._fd, CHUNK_BYTES)
        except BlockingIOError:
            return b""
        except OSError:
            raise InputUnavailable(READ_MESSAGE) from None


__all__ = [
    "CHUNK_BYTES",
    "ENCODING_MESSAGE",
    "InputUnavailable",
    "LIMIT_MESSAGE",
    "LineReader",
    "OBSERVE_MESSAGE",
    "ProtectedTerminal",
    "READ_MESSAGE",
    "RESTORE_FAILED_MESSAGE",
    "RETRY_LIMIT",
    "TerminalUnavailable",
    "UNAVAILABLE_MESSAGE",
    "WATCH_MESSAGE",
]
