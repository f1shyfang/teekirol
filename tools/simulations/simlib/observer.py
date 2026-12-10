"""The supervisor-side lifetime observer.

One observer exists per worker and it is armed *before* the worker imports any candidate
code: the worker installs the filter, passes the listener descriptor across the control
channel, and only then is candidate code allowed to load. The observer answers every
trapped syscall with a refusal, records the operation class and the phase it happened in,
and keeps answering until the kernel reports that no filtered task is left
(`SECCOMP_IOCTL_NOTIF_RECV` returning `ENOENT` once the worker is gone).

Loss is fail-closed. If the listener cannot be verified, if a notification cannot be
answered, if evidence disappears while the worker is still alive, or if the drain never
completes, the case can never be reported clean: the supervisor kills the worker and the
row settles inconclusive unless a violation was already witnessed, which settles it as a
failure. A witnessed violation survives any later loss, so dropping the final receipt
cannot erase it.

Records carry the coarse class, the phase and a nullable turn. No path, argument, payload,
or syscall name is stored.
"""

from __future__ import annotations

import errno
import os
import select
import threading
import time
from typing import Any

from . import seccomp

LISTENER_KIND = "anon_inode:seccomp notify"
MAX_NOTIFICATIONS = 256
POLL_SECONDS = 0.2


class ObserverLost(RuntimeError):
    """The observer can no longer guarantee coverage."""


class SandboxObserver:
    def __init__(self, listener: int) -> None:
        self._listener = listener
        self._thread: threading.Thread | None = None
        self._exited = threading.Event()
        self._closing = threading.Event()
        self._drained = threading.Event()
        self._lock = threading.Lock()
        self._violations: list[dict[str, Any]] = []
        self._answered = 0
        self._lost: str | None = None
        self._phase = "launch"
        self._turn: int | None = None
        self._registered = False

    # -- lifecycle ---------------------------------------------------------

    def verify_and_start(self) -> None:
        """Prove the descriptor is a seccomp notification listener, then start the loop."""
        try:
            kind = os.readlink(f"/proc/self/fd/{self._listener}")
        except OSError as error:
            raise ObserverLost(f"listener is not reachable: {error.errno}") from error
        if kind != LISTENER_KIND:
            raise ObserverLost("listener is not a seccomp notification descriptor")
        self._registered = True
        self._thread = threading.Thread(target=self._loop, name="sandbox-observer", daemon=True)
        self._thread.start()

    def set_phase(self, phase: str, turn: int | None = None) -> None:
        with self._lock:
            self._phase = phase
            self._turn = turn

    def begin_closing(self) -> None:
        """The worker is being ended; from here a missing filtered task means drained."""
        self._closing.set()

    def note_worker_exited(self) -> None:
        self._exited.set()

    def lost(self) -> str | None:
        return self._lost

    def drain(self, timeout: float) -> dict[str, Any]:
        """Join the loop and report what it witnessed. Called after the worker is reaped."""
        if self._thread is not None:
            self._thread.join(timeout)
        return {
            "registered": self._registered,
            "listener": LISTENER_KIND if self._registered else None,
            "drained": self._drained.is_set(),
            "exited": self._exited.is_set(),
            "answered": self._answered,
            "lost": self._lost,
            "violations": self.violations(),
        }

    def close(self) -> None:
        try:
            os.close(self._listener)
        except OSError:
            pass

    # -- results -----------------------------------------------------------

    def violations(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(item) for item in self._violations]

    def classes(self) -> list[str]:
        with self._lock:
            return sorted({str(item["class"]) for item in self._violations})

    # -- the loop ----------------------------------------------------------

    def _loop(self) -> None:
        while True:
            try:
                readable, _, _ = select.select([self._listener], [], [], POLL_SECONDS)
            except (OSError, ValueError):
                self._lost = "listener_closed"
                return
            if not readable:
                continue
            try:
                notification = seccomp.receive_notification(self._listener)
            except OSError as error:
                if error.errno == errno.ENOENT:
                    if self._closing.is_set():
                        self._drained.set()
                        return
                    # No filtered task is left while the worker is supposed to be running:
                    # coverage is gone, so the case cannot be clean.
                    self._lost = "coverage_gap"
                    return
                self._lost = f"recv_errno_{error.errno}"
                return
            self._record(int(notification.data.arch), int(notification.data.nr))
            failure = seccomp.deny_notification(self._listener, notification.id)
            if failure == errno.ENOENT:
                # The caller died before the refusal landed; the drain still has to finish.
                continue
            if failure is not None:
                self._lost = f"send_errno_{failure}"
                return

    def _record(self, arch: int, syscall_number: int) -> None:
        with self._lock:
            self._answered += 1
            if self._answered > MAX_NOTIFICATIONS:
                self._lost = "notification_overflow"
                return
            self._violations.append(
                {
                    "class": seccomp.classify(arch, syscall_number),
                    "phase": self._phase,
                    "turn": self._turn,
                }
            )
