"""Private terminal protection for one protected proof prompt.

The quickstart and the shipped example both read a proof code without echo, so
both need the same three-step protocol: save the exact settings, hide the code,
and give the code back to the caller only once the saved settings are confirmed
restored. Keeping that protocol in one private module is what stops the console
and the example from drifting apart. This module is package data, not public API,
and nothing here formats a descriptor, an operating-system message or any input.

The rules it implements:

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

import errno
from typing import Any, Final, Sequence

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


__all__ = [
    "ProtectedTerminal",
    "RESTORE_FAILED_MESSAGE",
    "RETRY_LIMIT",
    "TerminalUnavailable",
    "UNAVAILABLE_MESSAGE",
]
