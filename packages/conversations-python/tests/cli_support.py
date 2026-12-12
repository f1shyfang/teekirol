"""Shared, test-side support for the installed quickstart tests.

Everything here is ordinary, deterministic and local: a loopback HTTP fixture on
``127.0.0.1``, an isolated child environment, real pseudo-terminals and pipes, the
absolute installed console executable, and a fault-injection launcher that reaches
that same console entry from an isolated child process.

The launcher lives only in the tests. It rebinds the ``os`` and ``json`` entry
points the journal and HTTP paths use in its own process, records a bounded
ordering log (event slugs, ordinals, basenames and lock state only) and injects
either one synthetic filesystem failure or one synthetic abrupt exit at a named
point. The log records validation completion only after the installed parser
succeeded, and a directory flush as complete only after the real ``fsync``
returned. It records no journal value, identifier, submitted text, proof code,
credential or subject, and the production modules have no test hook.
"""

from __future__ import annotations

import fcntl
import fnmatch
import http.server
import json
import os
import pathlib
import pty
import select
import signal
import subprocess
import sys
import sysconfig
import tempfile
import termios
import threading
import time
from typing import Any, Iterable, Mapping, Sequence

# ------------------------------------------------------------------ synthetic ids

BASE_URL = "http://127.0.0.1:18471"
ORIGIN = BASE_URL
KID = "8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31"
TOKEN = f"tkc_{KID}.{'A' * 43}"
SUBJECT = "synthetic-cli-subject-01"

CONVERSATION = "2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8"
CHALLENGE = "c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
MESSAGE = "7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07"
REQUEST_ID = "0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d"
CREATED_AT = "2025-01-15T09:30:00.000Z"
ACCEPTED_AT = "2025-01-15T09:30:02.417Z"
EXPIRES_AT = "2025-01-15T09:35:00.000Z"

#: Synthetic caller input. Only ever compared, never printed.
MESSAGE_TEXT = "synthetic card text for the installed quickstart"
VERIFY_CODE = "481203"

START_PATH = "/v1/conversations"
CONVERSATION_PATH = f"{START_PATH}/{CONVERSATION}"
MESSAGES_PATH = f"{CONVERSATION_PATH}/messages"
VERIFICATION_PATH = f"{CONVERSATION_PATH}/verification"
HANDOFF_PATH = f"{CONVERSATION_PATH}/handoff"

CONSOLE_SCRIPT = "teekirol-conversations-quickstart"

#: The exact named configuration the quickstart reads.
ENVIRONMENT = {
    "TEEKIROL_URL": BASE_URL,
    "TEEKIROL_TOKEN": TOKEN,
    "TEEKIROL_SUBJECT": SUBJECT,
}

CANARIES = (MESSAGE_TEXT, VERIFY_CODE, TOKEN, SUBJECT)


def retry_message_path(client_message_id: str) -> str:
    return f"{MESSAGES_PATH}/{client_message_id}/retry"


def retry_proof_path(challenge_id: str, submission_id: str) -> str:
    return f"{VERIFICATION_PATH}/{challenge_id}/submissions/{submission_id}/retry"


def assert_content_free(text: str, label: str) -> None:
    """Fail when a caller canary appears, without ever printing the canary."""
    leaked = any(canary in text for canary in CANARIES)
    assert leaked is False, f"{label} must not contain caller input"


# ------------------------------------------------------------------- installation


def scripts_directory() -> pathlib.Path:
    """The installed console-script directory of this interpreter's environment."""
    configured = sysconfig.get_path("scripts")
    if configured:
        return pathlib.Path(configured)
    return pathlib.Path(sys.executable).parent


def console_executable() -> pathlib.Path:
    """The absolute installed console executable, resolved beside this Python.

    The script directory of this environment is tried first and the interpreter's
    own directory second, so the resolution never depends on ``PATH``.
    """
    for directory in (scripts_directory(), pathlib.Path(sys.executable).parent):
        candidate = directory / CONSOLE_SCRIPT
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate.resolve()
    raise AssertionError("the installed console script is missing beside this Python")


def isolated_environment(origin: str, **extra: str) -> dict[str, str]:
    """A minimal environment for one installed-console child process."""
    environment = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": tempfile.mkdtemp(prefix="teekirol-cli-home-"),
        "TEEKIROL_URL": origin,
        "TEEKIROL_TOKEN": TOKEN,
        "TEEKIROL_SUBJECT": SUBJECT,
    }
    environment.update(extra)
    return environment


# ------------------------------------------------------------------ loopback fixture


Action = tuple[Any, ...]


class _Handler(http.server.BaseHTTPRequestHandler):
    """One request of the deterministic loopback fixture."""

    protocol_version = "HTTP/1.1"
    fixture: "LoopbackFixture"

    def log_message(self, *args: object) -> None:  # noqa: D401 - silence the fixture
        """Keep the fixture quiet: nothing is written to any log."""

    def do_GET(self) -> None:  # noqa: N802 - http.server contract
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802 - http.server contract
        self._handle("POST")

    def _handle(self, method: str) -> None:
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else b""
        record = self.fixture._record(
            method, self.path, body, self.headers.get("idempotency-key")
        )
        action = self.fixture._next_action(method, self.path, record)
        kind = action[0]
        if kind == "drop":
            self.close_connection = True
            return
        if kind == "hang":
            self.fixture._release.wait(30.0)
            self.close_connection = True
            return
        headers = {"content-type": "application/json", "x-request-id": REQUEST_ID}
        if kind == "error":
            status, code = action[1], action[2]
            payload = json.dumps({"error": {"code": code, "requestId": REQUEST_ID}})
        else:
            status, body_value = action[1], action[2]
            payload = json.dumps(body_value)
            extra = action[3] if len(action) > 3 else {}
            headers.update(extra)
        encoded = payload.encode("utf-8")
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("content-length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)


class LoopbackFixture:
    """A scripted loopback origin with a recorded, bounded request journal.

    Each ``(method, path)`` route holds a queue of actions; the last action
    repeats, so a poll keeps observing the same state. An action is one of
    ``("json", status, body[, headers])``, ``("error", status, code)``,
    ``("drop",)`` (close without an answer) or ``("hang",)`` (hold the request
    open). A callable action receives the recorded request and returns one of
    those tuples.
    """

    def __init__(self, script: Mapping[tuple[str, str], Iterable[Action]]) -> None:
        self._script = {
            key: list(actions) for key, actions in script.items()
        }
        self._requests: list[dict[str, Any]] = []
        self._unscripted: list[tuple[str, str]] = []
        self._lock = threading.Lock()
        self._release = threading.Event()
        self._server: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._port = 0

    # ------------------------------------------------------------------ lifecycle

    def __enter__(self) -> LoopbackFixture:
        handler = type("_FixtureHandler", (_Handler,), {"fixture": self})
        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self._server.daemon_threads = True
        self._server.block_on_close = False
        self._port = self._server.server_address[1]
        self._thread = threading.Thread(
            target=self._server.serve_forever, name="loopback-fixture", daemon=True
        )
        self._thread.start()
        return self

    def __exit__(self, *exc_info: object) -> None:
        self._release.set()
        server = self._server
        self._server = None
        if server is not None:
            server.shutdown()
            server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None

    # -------------------------------------------------------------------- fixture

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self._port}"

    @property
    def requests(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(entry) for entry in self._requests]

    @property
    def unscripted(self) -> list[tuple[str, str]]:
        with self._lock:
            return list(self._unscripted)

    def keys(self) -> list[str]:
        return [f"{entry['method']} {entry['path']}" for entry in self.requests]

    def count(self, method: str, path: str) -> int:
        return sum(
            1
            for entry in self.requests
            if entry["method"] == method and entry["path"] == path
        )

    def wait_for(self, count: int, timeout: float = 15.0) -> None:
        """Block until at least ``count`` requests have arrived."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if len(self.requests) >= count:
                return
            time.sleep(0.01)
        raise AssertionError(f"the fixture did not receive {count} requests in time")

    def rescript(
        self, script: Mapping[tuple[str, str], Iterable[Action]]
    ) -> None:
        """Replace the scripted answers of a running fixture."""
        with self._lock:
            self._script = {key: list(actions) for key, actions in script.items()}

    def _record(
        self,
        method: str,
        target: str,
        body: bytes,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        path, _, query = target.partition("?")
        entry: dict[str, Any] = {
            "method": method,
            "path": path,
            "query": query,
            "has_body": bool(body),
            "body_length": len(body),
            "idempotency_key": None,
            "client_message_id": None,
            "challenge_id": None,
            "submission_id": None,
            "text_units": None,
        }
        if body:
            try:
                decoded = json.loads(body.decode("utf-8"))
            except ValueError:
                decoded = None
            if isinstance(decoded, dict):
                entry["client_message_id"] = decoded.get("clientMessageId")
                entry["challenge_id"] = decoded.get("challengeId")
                entry["submission_id"] = decoded.get("submissionId")
                text = decoded.get("text")
                if isinstance(text, str):
                    units = text.encode("utf-16-le", "surrogatepass")
                    entry["text_units"] = len(units) // 2
        if idempotency_key is not None:
            entry["idempotency_key"] = idempotency_key
        with self._lock:
            self._requests.append(entry)
        return entry

    def _queue_for(self, method: str, path: str) -> list[Action] | None:
        queue = self._script.get((method, path))
        if queue is not None:
            return queue
        for (scripted_method, pattern), actions in self._script.items():
            if scripted_method != method or not any(token in pattern for token in "*?["):
                continue
            if fnmatch.fnmatchcase(path, pattern):
                return actions
        return None

    def _next_action(self, method: str, target: str, record: dict[str, Any]) -> Action:
        path = target.partition("?")[0]
        with self._lock:
            queue = self._queue_for(method, path)
            if not queue:
                self._unscripted.append((method, path))
                return ("json", 500, {"unexpected": True})
            action = queue[0] if len(queue) == 1 else queue.pop(0)
        if callable(action):
            return action(record)
        return action


# ------------------------------------------------------------------- journal helper


def write_journal(
    path: pathlib.Path | str, record: Mapping[str, str], mode: int = 0o600
) -> pathlib.Path:
    """Write one fixture journal file with the quickstart's own byte layout."""
    target = pathlib.Path(path)
    target.write_text(json.dumps(dict(record), indent=2) + "\n", encoding="utf-8")
    target.chmod(mode)
    return target


def read_journal(path: pathlib.Path | str) -> dict[str, str]:
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def journal_mode(path: pathlib.Path | str) -> int:
    return pathlib.Path(path).stat().st_mode & 0o777


# ------------------------------------------------------------------ console process


def run_console(
    *arguments: str,
    origin: str,
    input_text: str | None = None,
    timeout: float = 60.0,
) -> subprocess.CompletedProcess[str]:
    """Run the installed console executable in an isolated child process."""
    return subprocess.run(
        [str(console_executable()), *arguments],
        input=input_text,
        env=isolated_environment(origin),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


class ConsoleProcess:
    """A running installed console process with optional protected stdin."""

    def __init__(
        self,
        *arguments: str,
        origin: str,
        environment: Mapping[str, str] | None = None,
        pipe_stdin: bool = True,
    ) -> None:
        selected = dict(isolated_environment(origin))
        if environment:
            selected.update(environment)
        self.process = subprocess.Popen(
            [str(console_executable()), *arguments],
            stdin=subprocess.PIPE if pipe_stdin else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=selected,
            text=True,
        )

    def close(self) -> None:
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=10.0)
        for stream in (self.process.stdout, self.process.stderr, self.process.stdin):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass

    def __enter__(self) -> ConsoleProcess:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def wait(self, timeout: float = 60.0) -> int:
        return self.process.wait(timeout=timeout)

    def wait_output(self, timeout: float = 60.0) -> tuple[int, str, str]:
        """Wait for the exit code and return the bounded captured output."""
        code = self.process.wait(timeout=timeout)
        out = self.process.stdout.read() if self.process.stdout else ""
        err = self.process.stderr.read() if self.process.stderr else ""
        return code, out, err


class PtyConsole:
    """The installed console attached to a real pseudo-terminal.

    The terminal state is inspected through its own copy of the slave descriptor
    the child reads, so the exact settings can be observed while the process runs
    and after it has gone. ``command`` replaces the console executable, which is
    how the test-only terminal-fault launcher reaches the same installed entry.
    """

    def __init__(
        self,
        *arguments: str,
        origin: str,
        environment: Mapping[str, str] | None = None,
        command: Sequence[str] | None = None,
    ) -> None:
        self._master, self._slave = pty.openpty()
        selected = dict(isolated_environment(origin))
        if environment:
            selected.update(environment)
        argv = [str(console_executable()), *arguments] if command is None else [
            *command,
            *arguments,
        ]
        self.process = subprocess.Popen(
            argv,
            stdin=self._slave,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=selected,
            text=False,
        )
        self._stderr = bytearray()
        self._stdout = bytearray()
        self._condition = threading.Condition()
        self._threads = [
            threading.Thread(
                target=self._pump, args=(self.process.stderr, self._stderr), daemon=True
            ),
            threading.Thread(
                target=self._pump, args=(self.process.stdout, self._stdout), daemon=True
            ),
        ]
        for thread in self._threads:
            thread.start()

    # ------------------------------------------------------------------ lifecycle

    def __enter__(self) -> PtyConsole:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def close(self) -> None:
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=10.0)
        for thread in self._threads:
            thread.join(timeout=5.0)
        os.close(self._master)
        os.close(self._slave)

    # --------------------------------------------------------------------- input

    def write_line(self, value: str) -> None:
        os.write(self._master, f"{value}\n".encode("utf-8"))

    def write(self, value: str) -> None:
        os.write(self._master, value.encode("utf-8"))

    # -------------------------------------------------------------------- output

    def stdout(self) -> str:
        with self._condition:
            return self._stdout.decode("utf-8", "replace")

    def stderr(self) -> str:
        with self._condition:
            return self._stderr.decode("utf-8", "replace")

    def wait_for_stderr(self, needle: str, timeout: float = 20.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if needle in self.stderr():
                return
            time.sleep(0.01)
        raise AssertionError("the expected prompt did not appear in time")

    def wait_for_stdout(self, needle: str, timeout: float = 20.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if needle in self.stdout():
                return
            time.sleep(0.01)
        raise AssertionError("the expected output did not appear in time")

    def wait_for_echo(self, enabled: bool, timeout: float = 20.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.echo_enabled() is enabled:
                return
            time.sleep(0.01)
        raise AssertionError("the terminal echo setting did not change in time")

    # --------------------------------------------------------------------- state

    def echo_enabled(self) -> bool:
        return bool(termios.tcgetattr(self._slave)[3] & termios.ECHO)

    def interrupt(self) -> None:
        self.process.send_signal(signal.SIGINT)

    def kill(self) -> None:
        self.process.send_signal(signal.SIGKILL)

    def wait(self, timeout: float = 60.0) -> int:
        code = self.process.wait(timeout=timeout)
        for thread in self._threads:
            thread.join(timeout=5.0)
        return code

    def _pump(self, stream: Any, buffer: bytearray) -> None:
        """Read raw bytes so a short line is delivered as soon as it arrives."""
        if stream is None:
            return
        descriptor = stream.fileno()
        while True:
            try:
                chunk = os.read(descriptor, 256)
            except OSError:
                break
            if not chunk:
                break
            with self._condition:
                buffer.extend(chunk)
                self._condition.notify_all()


# ----------------------------------------------------------------- fault launcher

LAUNCHER_SOURCE = '''"""Test-only fault-injection launcher for the installed console executable.

It rebinds the ``os`` and ``json`` entry points the journal and HTTP paths use in
this process only, records a bounded ordering log and injects one synthetic
filesystem failure or one synthetic abrupt exit. It reaches the actual installed
console script, so the entry point, argument parsing, journal and HTTP path are the
shipped ones. No journal value, identifier, submitted text, proof or credential is
recorded.

The log holds event slugs, ordinals, basenames and lock state only:

``start``, ``open`` (the journal descriptor the reader opens), ``validate`` (the
installed parser accepted the journal), ``link``/``replace`` (publication),
``temp-unlink``/``unlink`` (destructive attempts, recorded before the syscall),
``dir-sync`` (begin) and ``dir-sync-complete`` (the real flush returned),
``fault``, ``abrupt`` and ``exit``.
"""



import builtins
import errno
import fcntl
import json
import os
import runpy
import stat
import sys

LOG = os.environ["TEEKIROL_TEST_FAULT_LOG"]
FAULT = os.environ.get("TEEKIROL_TEST_FAULT", "")
ORDINAL = int(os.environ.get("TEEKIROL_TEST_FAULT_ORDINAL", "1"))
DIRECTORY = os.environ["TEEKIROL_TEST_FAULT_DIRECTORY"]
TARGET = os.environ["TEEKIROL_TEST_FAULT_TARGET"]
CONSOLE = os.environ["TEEKIROL_TEST_CONSOLE"]

counters = {"link": 0, "replace": 0, "dir-sync": 0}
pending = {"publication": None}

link_original = os.link
replace_original = os.replace
fsync_original = os.fsync
unlink_original = os.unlink
open_original = os.open
loads_original = json.loads


def log(event, **fields):
    entry = {"event": event}
    entry.update(fields)
    with builtins.open(LOG, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry) + "\\n")


def basename(name):
    if isinstance(name, bytes):
        name = name.decode("utf-8", "replace")
    return os.path.basename(os.fspath(name))


def is_temporary(name):
    base = basename(name)
    return base.startswith("." + TARGET + ".") and base.endswith(".tmp")


def lock_state():
    try:
        descriptor = open_original(DIRECTORY, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return "unknown"
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return "held"
    except OSError:
        return "unknown"
    else:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        return "free"
    finally:
        os.close(descriptor)


def fail(at, **fields):
    log("fault", at=at, lock=lock_state(), **fields)
    raise OSError(errno.EIO, "synthetic filesystem failure")


def stop(at, **fields):
    log("abrupt", at=at, lock=lock_state(), **fields)
    os._exit(9)


def loads_(text, *args, **kwargs):
    value = loads_original(text, *args, **kwargs)
    if isinstance(value, dict) and "origin" in value and "phase" in value:
        log("validate", lock=lock_state())
    return value


def open_(path, flags, mode=0o777, *, dir_fd=None):
    descriptor = open_original(path, flags, mode, dir_fd=dir_fd)
    if basename(path) == TARGET:
        log("open", target=TARGET, relative=dir_fd is not None, lock=lock_state())
    return descriptor


def link_(source, destination, *, src_dir_fd=None, dst_dir_fd=None, follow_symlinks=True):
    publishes = basename(destination) == TARGET
    ordinal = counters["link"] + 1
    if publishes and FAULT == "before-link" and ordinal == ORDINAL:
        fail("before-link", ordinal=ordinal)
    result = link_original(
        source,
        destination,
        src_dir_fd=src_dir_fd,
        dst_dir_fd=dst_dir_fd,
        follow_symlinks=follow_symlinks,
    )
    if publishes:
        counters["link"] = ordinal
        pending["publication"] = ("link", ordinal)
        log("link", ordinal=ordinal, lock=lock_state())
        if FAULT == "abrupt-after-link" and ordinal == ORDINAL:
            stop("abrupt-after-link", ordinal=ordinal)
    return result


def replace_(source, destination, *, src_dir_fd=None, dst_dir_fd=None):
    publishes = basename(destination) == TARGET
    ordinal = counters["replace"] + 1
    if publishes and FAULT == "before-replace" and ordinal == ORDINAL:
        fail("before-replace", ordinal=ordinal)
    result = replace_original(
        source, destination, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd
    )
    if publishes:
        counters["replace"] = ordinal
        pending["publication"] = ("replace", ordinal)
        log("replace", ordinal=ordinal, lock=lock_state())
        if FAULT == "abrupt-after-replace" and ordinal == ORDINAL:
            stop("abrupt-after-replace", ordinal=ordinal)
    return result


def unlink_(path, *, dir_fd=None):
    if basename(path) == TARGET:
        log("unlink", target=TARGET, lock=lock_state())
        # Recorded before the syscall, so a failed rollback is never invisible.
        return unlink_original(path, dir_fd=dir_fd)
    if is_temporary(path):
        log("temp-unlink", lock=lock_state())
        if FAULT == "temp-unlink":
            fail("temp-unlink")
    return unlink_original(path, dir_fd=dir_fd)


def fsync_(descriptor):
    if stat.S_ISDIR(os.fstat(descriptor).st_mode):
        counters["dir-sync"] += 1
        ordinal = counters["dir-sync"]
        publication = pending["publication"]
        pending["publication"] = None
        log(
            "dir-sync",
            ordinal=ordinal,
            after=None if publication is None else publication[0],
            lock=lock_state(),
        )
        if FAULT == "dir-sync" and ordinal == ORDINAL:
            fail("dir-sync", ordinal=ordinal)
        if (
            publication is not None
            and FAULT == "post-" + publication[0] + "-dir-sync"
            and publication[1] == ORDINAL
        ):
            fail(FAULT, ordinal=publication[1])
        result = fsync_original(descriptor)
        log("dir-sync-complete", ordinal=ordinal, lock=lock_state())
        return result
    return fsync_original(descriptor)


os.open = open_
os.link = link_
os.replace = replace_
os.unlink = unlink_
os.fsync = fsync_
json.loads = loads_

sys.argv = ["teekirol-conversations-quickstart"] + sys.argv[1:]
log("start", fault=FAULT or None, ordinal=ORDINAL, lock=lock_state())
try:
    runpy.run_path(CONSOLE, run_name="__main__")
except SystemExit as exit_code:
    code = exit_code.code
    code = 0 if code is None else code if isinstance(code, int) else 1
    log("exit", code=code)
    sys.exit(code)
else:
    log("exit", code=0)
'''


TERMINAL_LAUNCHER_SOURCE = '''"""Test-only terminal-fault launcher for the installed console and the example.

It reaches the shipped entry point or the packaged example with ``runpy``, so the
imports, prompts, journal and HTTP path are the installed ones, and it rebinds only
``termios.tcsetattr`` in its own process. The log records event slugs plus the kind
of call (``setup`` or ``restore``, read from the saved ``ECHO`` bit), its ordinal
and the injected action; it never records a descriptor, a setting, an input line or
a credential. The ``changed-fail-always`` action applies the real call first and
only then reports a failure, which is the documented partial change: the settings
really did change, so nothing but a bounded repair can put them back.
"""

import errno
import json
import os
import runpy
import sys
import termios

LOG = os.environ["TEEKIROL_TEST_TERMINAL_LOG"]
FAULT = os.environ.get("TEEKIROL_TEST_TERMINAL_FAULT", "")
TARGET = os.environ["TEEKIROL_TEST_TERMINAL_TARGET"]

tcsetattr_original = termios.tcsetattr
counters = {"setup": 0, "restore": 0}
#: The two native shapes of one interrupted call, both injected exactly once.
INTERRUPTING_ACTIONS = ("interrupt-once", "interrupt-native-once")


def log(event, **fields):
    entry = {"event": event}
    entry.update(fields)
    with open(LOG, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry) + "\\n")


def action(kind):
    which, _, how = FAULT.partition(":")
    return how if which == kind else ""


def tcsetattr_(descriptor, when, attributes, *args, **kwargs):
    hidden = not bool(attributes[3] & termios.ECHO)
    kind = "setup" if hidden else "restore"
    counters[kind] += 1
    ordinal = counters[kind]
    how = action(kind)
    applied = how if (how == "fail-always" or ordinal == 1) else None
    log("setattr", kind=kind, ordinal=ordinal, action=applied)
    if how == "changed-fail-always":
        # The documented partial change: the settings really did change and the
        # call still reported a failure, so only a bounded repair can put them back.
        tcsetattr_original(descriptor, when, attributes, *args, **kwargs)
        raise OSError(errno.EIO, "synthetic terminal failure")
    if how == "fail-always" or (
        how in INTERRUPTING_ACTIONS + ("fail-once",) and ordinal == 1
    ):
        if how == "interrupt-once":
            raise InterruptedError(errno.EINTR, "synthetic interrupt")
        if how == "interrupt-native-once":
            raise termios.error(errno.EINTR, "synthetic interrupt")
        raise OSError(errno.EIO, "synthetic terminal failure")
    return tcsetattr_original(descriptor, when, attributes, *args, **kwargs)


termios.tcsetattr = tcsetattr_

sys.argv = [os.path.basename(TARGET)] + sys.argv[1:]
log("start", fault=FAULT or None)
try:
    runpy.run_path(TARGET, run_name="__main__")
except SystemExit as exit_code:
    code = exit_code.code
    if isinstance(code, str):
        # The interpreter prints such a message itself; do the same so a fixed
        # diagnostic reaches stderr unchanged through this wrapper.
        sys.stderr.write(code + "\\n")
        sys.stderr.flush()
        code = 1
    code = 0 if code is None else code if isinstance(code, int) else 1
    log("exit", code=code)
    sys.exit(code)
else:
    log("exit", code=0)
'''


def install_terminal_launcher(directory: pathlib.Path | str) -> pathlib.Path:
    """Write the test-only terminal-fault launcher into a private directory."""
    path = pathlib.Path(directory) / "terminal_launcher.py"
    path.write_text(TERMINAL_LAUNCHER_SOURCE, encoding="utf-8")
    return path


def installed_example() -> pathlib.Path:
    """The packaged example inside this environment's installed wheel."""
    from importlib import resources

    located = resources.files("teekirol_conversations").joinpath(
        "examples/support_conversation.py"
    )
    return pathlib.Path(str(located)).resolve()


def terminal_environment(
    *, target: pathlib.Path | str, log_path: pathlib.Path | str, fault: str
) -> dict[str, str]:
    """The three variables the test-only terminal launcher reads."""
    return {
        "TEEKIROL_TEST_TERMINAL_TARGET": str(target),
        "TEEKIROL_TEST_TERMINAL_LOG": str(log_path),
        "TEEKIROL_TEST_TERMINAL_FAULT": fault,
    }


def terminal_events(log_path: pathlib.Path | str) -> list[dict[str, Any]]:
    """Read the bounded launcher log of one terminal-fault run."""
    path = pathlib.Path(log_path)
    if not path.exists():
        return []
    entries: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            entries.append(json.loads(line))
    return entries


def queued_input(descriptor: int, timeout: float = 2.0) -> bytes:
    """Whatever is still queued on a pseudo-terminal, read without hanging.

    It is used to show that a failed setup never consumed the protected line: the
    bytes are still there after the child has gone.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            ready, _, _ = select.select([descriptor], [], [], 0.05)
        except OSError:
            return b""
        if not ready:
            continue
        try:
            return os.read(descriptor, 4096)
        except BlockingIOError:
            continue
        except OSError:
            return b""
    return b""


def install_launcher(directory: pathlib.Path | str) -> pathlib.Path:
    """Write the test launcher into a private directory."""
    path = pathlib.Path(directory) / "fault_launcher.py"
    path.write_text(LAUNCHER_SOURCE, encoding="utf-8")
    return path


def launcher_environment(
    *,
    origin: str,
    journal_path: pathlib.Path,
    log_path: pathlib.Path,
    fault: str = "",
    ordinal: int = 1,
) -> dict[str, str]:
    """The isolated environment one launcher child process needs."""
    return isolated_environment(
        origin,
        TEEKIROL_TEST_CONSOLE=str(console_executable()),
        TEEKIROL_TEST_FAULT_LOG=str(log_path),
        TEEKIROL_TEST_FAULT=fault,
        TEEKIROL_TEST_FAULT_ORDINAL=str(ordinal),
        TEEKIROL_TEST_FAULT_DIRECTORY=str(pathlib.Path(journal_path).parent),
        TEEKIROL_TEST_FAULT_TARGET=pathlib.Path(journal_path).name,
    )


def run_launcher(
    launcher: pathlib.Path,
    *arguments: str,
    origin: str,
    journal_path: pathlib.Path,
    log_path: pathlib.Path,
    fault: str = "",
    ordinal: int = 1,
    input_text: str | None = None,
    timeout: float = 60.0,
) -> subprocess.CompletedProcess[str]:
    """Run the installed console entry under the fault-injection launcher."""
    environment = launcher_environment(
        origin=origin,
        journal_path=journal_path,
        log_path=log_path,
        fault=fault,
        ordinal=ordinal,
    )
    return subprocess.run(
        [sys.executable, str(launcher), *arguments],
        input=input_text,
        env=environment,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def spawn_launcher(
    launcher: pathlib.Path,
    *arguments: str,
    origin: str,
    journal_path: pathlib.Path,
    log_path: pathlib.Path,
    fault: str = "",
    ordinal: int = 1,
) -> subprocess.Popen[str]:
    """Start one launcher child and return it while it runs.

    The ordering log is readable while the child is alive, so a test can observe
    which durable steps completed before the first request arrived.
    """
    return subprocess.Popen(
        [sys.executable, str(launcher), *arguments],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=launcher_environment(
            origin=origin,
            journal_path=journal_path,
            log_path=log_path,
            fault=fault,
            ordinal=ordinal,
        ),
        text=True,
    )


def wait_for_event(
    log_path: pathlib.Path, name: str, timeout: float = 30.0
) -> list[dict[str, Any]]:
    """Block until the launcher log holds ``name`` and return the log so far."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        events = launcher_events(log_path)
        if name in event_names(events):
            return events
        time.sleep(0.01)
    raise AssertionError(f"the launcher never recorded {name!r}")


def launcher_events(log_path: pathlib.Path) -> list[dict[str, Any]]:
    """Read the bounded launcher log."""
    if not log_path.exists():
        return []
    events: list[dict[str, Any]] = []
    for line in log_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            events.append(json.loads(line))
    return events


def event_names(events: Sequence[Mapping[str, Any]]) -> list[str]:
    return [str(entry.get("event")) for entry in events]


# ------------------------------------------------------- in-process test fixtures


class Collector:
    """A bounded write-only stream for in-process runs."""

    def __init__(self) -> None:
        self.chunks: list[str] = []

    def write(self, text: str) -> int:
        self.chunks.append(text)
        return len(text)

    def flush(self) -> None:
        return None

    def text(self) -> str:
        return "".join(self.chunks)


def pipe_lines(lines: Sequence[str], *, hold: bool = False) -> tuple[int, int]:
    """An ordinary protected input pipe carrying queued lines."""
    read_fd, write_fd = os.pipe()
    if lines:
        os.write(write_fd, "".join(f"{line}\n" for line in lines).encode("utf-8"))
    if not hold:
        os.close(write_fd)
        write_fd = -1
    return read_fd, write_fd


def terminal_pair() -> tuple[int, int]:
    """A real pseudo-terminal pair for in-process input tests."""
    return pty.openpty()


def echo_enabled(descriptor: int) -> bool:
    return bool(termios.tcgetattr(descriptor)[3] & termios.ECHO)


def terminal_attributes(descriptor: int) -> list[Any]:
    """The exact seven-member terminal setting tuple of one descriptor."""
    return list(termios.tcgetattr(descriptor))


def hold_directory_lock(path: pathlib.Path | str) -> int:
    """Take the attempt-directory lock the way a competing writer would."""
    directory = pathlib.Path(path).parent
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return descriptor


def directory_lock_state(path: pathlib.Path | str) -> str:
    """Probe the attempt-directory lock without disturbing the holder."""
    directory = pathlib.Path(path).parent
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return "held"
    except OSError:
        return "unknown"
    else:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        return "free"
    finally:
        os.close(descriptor)


def release_lock(descriptor: int) -> None:
    try:
        os.close(descriptor)
    except OSError:
        pass


# --------------------------------------------------------------------- responses


def create_start_body() -> dict[str, object]:
    return {"conversationId": CONVERSATION, "createdAt": CREATED_AT}


def receipt_body(client_message_id: str) -> dict[str, object]:
    return {
        "conversationId": CONVERSATION,
        "clientMessageId": client_message_id,
        "messageId": MESSAGE,
        "acceptedAt": ACCEPTED_AT,
        "status": "accepted",
    }


def echo_receipt(record: dict[str, Any]) -> Action:
    """A 202 receipt echoing the client message ID the caller actually sent."""
    return ("json", 202, receipt_body(str(record["client_message_id"])))


def conversation_state(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "conversationId": CONVERSATION,
        "createdAt": CREATED_AT,
        "access": "empty",
        "verificationState": "none",
        "challenge": None,
        "retrySubmissionId": None,
        "handoff": None,
    }
    body.update(overrides)
    return body


def answerable_state() -> dict[str, object]:
    return conversation_state(
        access="locked",
        verificationState="answerable",
        challenge={"challengeId": CHALLENGE, "expiresAt": EXPIRES_AT},
    )


def verified_state(**overrides: object) -> dict[str, object]:
    return conversation_state(
        access="verified", verificationState="verified", **overrides
    )


def empty_page() -> dict[str, object]:
    return {"messages": [], "nextCursor": None}


def page_body(count: int = 1, *, more: bool = False) -> dict[str, object]:
    messages = [
        {
            "messageId": MESSAGE,
            "role": "assistant",
            "createdAt": ACCEPTED_AT,
            "text": "synthetic reply text",
        }
        for _ in range(count)
    ]
    return {"messages": messages, "nextCursor": "synthetic-cursor" if more else None}


def journal_record(**overrides: str) -> dict[str, str]:
    record: dict[str, str] = {
        "origin": ORIGIN,
        "phase": "start",
        "k": "5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47",
    }
    record.update(overrides)
    return record


def directory_for(prefix: str = "teekirol-cli-") -> pathlib.Path:
    return pathlib.Path(tempfile.mkdtemp(prefix=prefix))


def attempt_directory(prefix: str = "teekirol-attempt-") -> pathlib.Path:
    """One ordinary private attempt directory, mode 0700, as the quickstart wants."""
    directory = pathlib.Path(tempfile.mkdtemp(prefix=prefix))
    directory.chmod(0o700)
    return directory


def fifo_path(directory: pathlib.Path | str, name: str = "attempt.json") -> pathlib.Path:
    """A FIFO at the attempt path: a nonregular target the reader must refuse."""
    target = pathlib.Path(directory) / name
    os.mkfifo(target, 0o600)
    return target
