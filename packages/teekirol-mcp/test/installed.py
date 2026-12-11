"""Independent installed-wire harness for the Teekirol MCP developer preview.

The harness speaks raw JSON-RPC 2.0 lines to the installed `@teekirol/mcp`
executable through the fixed supervisor launcher, over genuine OS pipes it
creates with `os.pipe`. It never imports or evaluates package code: every
expected value comes from this module's own approved literals or from the
independent `test/contract.py` oracle, which the harness calls with neutral
parsed wire values.

What it observes:

* process identity and containment for every spawned lane (real Node PID found
  through scoped descendants only, cgroup limits, rlimits, capabilities,
  namespaces, read-only controlled mounts);
* legacy and modern catalog serving, per-era result encoding, cross-era and
  restart equality, and a supported inline opening;
* finite `subscriptions/listen`, version retry, ordinary slow-reader
  backpressure, and the lifecycle and failure cases;
* terminal bounds: exit status, bounded diagnostics, no residual process.

What it never records: raw traffic, environment values, file contents or paths
outside the controlled scope. Evidence holds case names, counts, deterministic
hashes of approved application objects, identity observations and fixed failure
codes.

    python3 test/installed.py --launcher <fixed launcher> \
        --openapi <pinned v1.yaml> --evidence <directory>
"""

from __future__ import annotations

import argparse
import array
import collections
import fcntl
import hashlib
import json
import os
import select
import selectors
import signal
import subprocess
import sys
import termios
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))

import contract  # noqa: E402  (the independent oracle, not package code)

HARNESS = "installed-wire"
HARNESS_VERSION = "1"

# The fixed launcher execs this command line; both arguments are approved
# literals rather than harness inputs.
LAUNCHER_ARGUMENTS = ["/node", "/package/dist/main.mjs"]

# Supervisor containment: 384 MiB (402653184 bytes) of memory and 32 pids.
SCOPED_MEMORY_MAX = "402653184"
SCOPED_PIDS_MAX = "32"
SCOPED_NOFILE = 64

SERVER_IDENTITY = {"name": "@teekirol/mcp", "version": "0.1.0"}
LEGACY_REVISION = "2025-11-25"
MODERN_REVISION = "2026-07-28"
SUPPORTED_REVISIONS = ["2026-07-28", "2025-11-25"]
# One future date claimed in both opening shapes: the legacy `initialize` is
# counter-offered 2025-11-25, while a modern envelope is refused as unsupported.
FUTURE_REVISION = "2027-01-01"
UNSUPPORTED_DISCOVERY = FUTURE_REVISION
UNSUPPORTED_PINNED = "2027-02-02"

VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities"
SUBSCRIPTION_KEY = "io.modelcontextprotocol/subscriptionId"
SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo"

ENVELOPE = {VERSION_KEY: MODERN_REVISION, CAPABILITIES_KEY: {}}
MODERN_META = {SERVER_INFO_KEY: SERVER_IDENTITY}
ADVERTISED_CAPABILITIES = {"tools": {"listChanged": False}}

TOOL_NAMES = list(contract.TOOL_NAMES)
MAX_APPLICATION_BYTES = contract.MAX_APPLICATION_BYTES

PIPE_BYTES = 4096
MAX_FRAME_BYTES = 4 * 1024 * 1024
MAX_STDERR_BYTES = 512
MAX_FRAMES = 512

FRAME_DEADLINE = 5.0
EXIT_LIMIT = 1.0
RESUME_WINDOW = 0.5
CANCEL_SETTLE = 0.06
HOLD_WINDOW = 0.05
QUIET_WINDOW = 0.15
FILL_LIMIT = 2.0
SLOW_READER_REQUESTS = 64
STALL_FLOOR = 0.30

CONTROLLED_PATHS = (
    "/",
    "/node",
    "/package",
    "/lib64/ld-linux-x86-64.so.2",
    "/usr/lib/x86_64-linux-gnu/libc.so.6",
)

CASE_ORDER = (
    "legacy_catalog",
    "legacy_ping_before_initialized",
    "legacy_future_version",
    "modern_catalog",
    "modern_restart",
    "modern_inline_first",
    "modern_listen",
    "version_retry",
    "slow_reader_drain",
    "slow_reader_stall",
    "tool_failures",
    "rpc_failures",
    "framing",
    "corrupt_frame",
    "input_overflow",
    "queued_cancellation",
    "eof_pending_work",
    "broken_stdout",
    "sigint_shutdown",
    "sigterm_shutdown",
)

DIAGNOSTIC_INVALID_FRAME = b"INVALID_FRAME\n"
DIAGNOSTIC_TRANSPORT_FAILURE = b"TRANSPORT_FAILURE\n"


class HarnessError(Exception):
    """A bounded harness failure carrying one fixed code."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Checks:
    """Assertion accounting for one case."""

    def __init__(self, case: str) -> None:
        self.case = case
        self.count = 0
        self.responses = 0
        self.digest: str | None = None
        self.failures: list[str] = []
        self.notes: dict[str, Any] = {}

    def expect(self, condition: object, code: str) -> bool:
        self.count += 1
        if condition:
            return True
        self.failures.append(f"{self.case}:{code}")
        return False

    def equal(self, observed: object, expected: object, code: str) -> bool:
        return self.expect(observed == expected, code)


# --- wire values -------------------------------------------------------------


def compact(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def digest_of(values: Iterable[Any]) -> str:
    payload = "|".join(canonical(value) for value in values)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def request(identifier: Any, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"jsonrpc": "2.0", "id": identifier, "method": method}
    if params is not None:
        frame["params"] = params
    return frame


def modern(identifier: Any, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    """A modern request: `_meta` carries the envelope, everything else its level.

    Only the per-request envelope lives under `_meta`; `name`, `arguments` and
    `notifications` stay in `params` where the wire expects them. An explicit
    `_meta` in `params` overrides individual envelope members, which is how the
    malformed-metadata cases stay explicit about the claim they send.
    """
    supplied = dict(params or {})
    meta = dict(ENVELOPE)
    override = supplied.pop("_meta", None)
    if isinstance(override, dict):
        meta.update(override)
    return request(identifier, method, {"_meta": meta, **supplied})


def initialize(identifier: Any, protocol_version: str = LEGACY_REVISION) -> dict[str, Any]:
    return request(
        identifier,
        "initialize",
        {
            "protocolVersion": protocol_version,
            "capabilities": {},
            "clientInfo": {"name": "teekirol-installed-harness", "version": HARNESS_VERSION},
        },
    )


def initialized() -> dict[str, Any]:
    return {"jsonrpc": "2.0", "method": "notifications/initialized"}


def cancelled(identifier: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": identifier}}


def encode(frame: dict[str, Any]) -> bytes:
    return compact(frame).encode("utf-8") + b"\n"


def call_frame(identifier: Any, era: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    params = {"name": name, "arguments": arguments}
    if era == "modern":
        return modern(identifier, "tools/call", params)
    return request(identifier, "tools/call", params)


def catalog_frames(first: int, era: str) -> list[dict[str, Any]]:
    return [
        call_frame(first + offset, era, name, arguments)
        for offset, (name, arguments) in enumerate(contract.SUCCESS_CALLS)
    ]


def expected_applications() -> list[dict[str, Any]]:
    return [contract.expected_application(name, arguments) for name, arguments in contract.SUCCESS_CALLS]


def neutral(result: dict[str, Any]) -> dict[str, Any]:
    """The approved application envelope, with the era encoding removed."""
    return {"content": result.get("content"), "structuredContent": result.get("structuredContent")}


def pause(seconds: float) -> None:
    end = time.monotonic() + seconds
    while True:
        remaining = end - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(remaining, 0.01))


# --- process identity --------------------------------------------------------


def scoped_children(pid: int) -> list[int]:
    try:
        text = Path(f"/proc/{pid}/task/{pid}/children").read_text(encoding="ascii")
    except OSError:
        return []
    return [int(token) for token in text.split() if token.isdigit()]


def scoped_descendants(pid: int, limit: int = 64) -> list[int]:
    """Walk only this process's own children; no unrelated process is inspected."""
    seen: list[int] = [pid]
    pending: list[int] = [pid]
    while pending and len(seen) < limit:
        current = pending.pop(0)
        for child in scoped_children(current):
            if child in seen or len(seen) >= limit:
                continue
            seen.append(child)
            pending.append(child)
    return seen


def process_arguments(pid: int) -> list[str]:
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return []
    return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]


def find_target(launcher_pid: int) -> int | None:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        for pid in scoped_descendants(launcher_pid):
            if pid == launcher_pid:
                continue
            if process_arguments(pid)[: len(LAUNCHER_ARGUMENTS)] == LAUNCHER_ARGUMENTS:
                return pid
        pause(0.01)
    return None


def cgroup_path(pid: int) -> str:
    try:
        text = Path(f"/proc/{pid}/cgroup").read_text(encoding="utf-8")
    except OSError:
        return ""
    for line in text.splitlines():
        fields = line.split("::", 1)
        if len(fields) == 2:
            return fields[1].strip()
    return ""


def cgroup_value(path: str, name: str) -> str | None:
    if not path:
        return None
    try:
        return Path(f"/sys/fs/cgroup{path}/{name}").read_text(encoding="ascii").strip()
    except OSError:
        return None


def cgroup_processes(path: str) -> int:
    if not path:
        return 0
    try:
        text = Path(f"/sys/fs/cgroup{path}/cgroup.procs").read_text(encoding="ascii")
    except OSError:
        return 0
    return len([line for line in text.splitlines() if line.strip()])


def limit_value(pid: int, label: str, index: int) -> int | None:
    try:
        text = Path(f"/proc/{pid}/limits").read_text(encoding="utf-8")
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith(label):
            fields = line.split()
            if len(fields) > index and fields[index].isdigit():
                return int(fields[index])
    return None


def capability_effective(pid: int) -> str:
    try:
        text = Path(f"/proc/{pid}/status").read_text(encoding="utf-8")
    except OSError:
        return ""
    for line in text.splitlines():
        if line.startswith("CapEff:"):
            return line.split()[1]
    return ""


def namespace_inode(pid: int, name: str) -> str:
    try:
        return os.readlink(f"/proc/{pid}/ns/{name}")
    except OSError:
        return ""


def mount_table(pid: int) -> dict[str, set[str]]:
    try:
        text = Path(f"/proc/{pid}/mountinfo").read_text(encoding="utf-8")
    except OSError:
        return {}
    table: dict[str, set[str]] = {}
    for line in text.splitlines():
        fields = line.split(" ")
        if len(fields) < 6:
            continue
        table[fields[4]] = set(fields[5].split(","))
    return table


def observe_identity(launcher_pid: int, node_pid: int) -> dict[str, Any]:
    """Containment facts of the actual Node process, with no environment values."""
    path = cgroup_path(node_pid)
    own_path = cgroup_path(os.getpid())
    table = mount_table(node_pid)
    writable = [
        point
        for point, options in table.items()
        if "rw" in options and not point.startswith(("/proc", "/dev", "/sys"))
    ]
    return {
        "launcher_pid": launcher_pid,
        "node_pid": node_pid,
        "arguments": process_arguments(node_pid)[:2],
        "core_limit": limit_value(node_pid, "Max core file size", 4),
        "nofile_soft": limit_value(node_pid, "Max open files", 3),
        "nofile_hard": limit_value(node_pid, "Max open files", 4),
        "cap_effective": capability_effective(node_pid),
        "memory_max": cgroup_value(path, "memory.max"),
        "pids_max": cgroup_value(path, "pids.max"),
        "cgroup_scope": path.endswith(".scope"),
        "cgroup_separate": bool(path) and path != own_path,
        "namespaces": {
            "mnt": namespace_inode(node_pid, "mnt") != namespace_inode(os.getpid(), "mnt"),
            "net": namespace_inode(node_pid, "net") != namespace_inode(os.getpid(), "net"),
        },
        "controlled_mounts": [
            [point, point in table, "ro" in table.get(point, set()) and "rw" not in table.get(point, set())]
            for point in CONTROLLED_PATHS
        ],
        "writable_mounts": len(writable),
    }


def verify_identity(checks: Checks, record: dict[str, Any]) -> None:
    checks.equal(record.get("arguments"), LAUNCHER_ARGUMENTS, "IDENTITY_ARGUMENTS")
    checks.equal(record.get("core_limit"), 0, "IDENTITY_CORE_LIMIT")
    checks.equal(record.get("nofile_soft"), SCOPED_NOFILE, "IDENTITY_NOFILE")
    checks.expect((record.get("nofile_hard") or 0) >= SCOPED_NOFILE, "IDENTITY_NOFILE_HARD")
    checks.equal(record.get("cap_effective"), "0" * 16, "IDENTITY_CAPABILITIES")
    checks.equal(record.get("memory_max"), SCOPED_MEMORY_MAX, "IDENTITY_MEMORY_MAX")
    checks.equal(record.get("pids_max"), SCOPED_PIDS_MAX, "IDENTITY_PIDS_MAX")
    checks.expect(record.get("cgroup_scope"), "IDENTITY_SCOPE_UNIT")
    checks.expect(record.get("cgroup_separate"), "IDENTITY_SCOPE_SEPARATE")
    checks.expect(record["namespaces"]["mnt"], "IDENTITY_MOUNT_NAMESPACE")
    checks.expect(record["namespaces"]["net"], "IDENTITY_NETWORK_NAMESPACE")
    for _point, present, read_only in record["controlled_mounts"]:
        checks.expect(present, "IDENTITY_MOUNT_PRESENT")
        checks.expect(read_only, "IDENTITY_MOUNT_READ_ONLY")


# --- pipe lane ---------------------------------------------------------------


class Wire:
    """One installed process reachable through genuine, bounded pipes."""

    def __init__(self, launcher: Path, checks: Checks) -> None:
        self.checks = checks
        self.node_pid: int | None = None
        self.cgroup = ""
        self.identity: dict[str, Any] = {}
        self.stderr_eof = False
        self.stdout_eof = False
        self.buffer = b""
        self.frames: collections.deque[dict[str, Any]] = collections.deque()
        self.stderr_bytes = 0
        self.stderr_text = b""
        self.selector = selectors.DefaultSelector()
        self.stdin_w = -1
        self.stdout_r = -1
        self.stderr_r = -1
        self.process: subprocess.Popen[bytes] | None = None

        stdin_r, self.stdin_w = os.pipe()
        self.stdout_r, stdout_w = os.pipe()
        self.stderr_r, stderr_w = os.pipe()
        fcntl.fcntl(stdout_w, fcntl.F_SETPIPE_SZ, PIPE_BYTES)
        self.capacity = fcntl.fcntl(self.stdout_r, fcntl.F_GETPIPE_SZ)
        os.set_blocking(self.stdin_w, False)
        os.set_blocking(self.stdout_r, False)
        os.set_blocking(self.stderr_r, False)
        try:
            self.process = subprocess.Popen(
                [str(launcher)],
                stdin=stdin_r,
                stdout=stdout_w,
                stderr=stderr_w,
                close_fds=True,
            )
        except BaseException:
            for descriptor in (stdin_r, stdout_w, stderr_w, self.stdin_w, self.stdout_r, self.stderr_r):
                try:
                    os.close(descriptor)
                except OSError:
                    pass
            self.stdin_w = -1
            self.stdout_r = -1
            self.stderr_r = -1
            self.selector.close()
            raise
        for descriptor in (stdin_r, stdout_w, stderr_w):
            os.close(descriptor)
        self.selector.register(self.stdout_r, selectors.EVENT_READ, "stdout")
        self.selector.register(self.stderr_r, selectors.EVENT_READ, "stderr")
        try:
            self.node_pid = find_target(self.process.pid)
            if self.node_pid is None:
                raise HarnessError("IDENTITY_NODE_MISSING")
            self.cgroup = cgroup_path(self.node_pid)
            self.identity = observe_identity(self.process.pid, self.node_pid)
        except BaseException:
            self.shutdown()
            raise

    # -- reading ------------------------------------------------------------

    def _unregister(self, descriptor: int) -> None:
        try:
            self.selector.unregister(descriptor)
        except (KeyError, ValueError, OSError):
            pass

    def _accept_line(self, line: bytes) -> None:
        if not line:
            self.checks.expect(False, "EMPTY_FRAME")
            return
        try:
            text = line.decode("utf-8")
        except UnicodeDecodeError:
            self.checks.expect(False, "UNDECODABLE_FRAME")
            return
        try:
            frame = json.loads(text)
        except json.JSONDecodeError:
            self.checks.expect(False, "UNPARSEABLE_FRAME")
            return
        if not isinstance(frame, dict):
            self.checks.expect(False, "NONOBJECT_FRAME")
            return
        self.checks.responses += 1
        if len(self.frames) >= MAX_FRAMES:
            self.checks.expect(False, "FRAME_BACKLOG")
            return
        self.frames.append(frame)

    def _read_stdout(self) -> None:
        try:
            chunk = os.read(self.stdout_r, 65536)
        except BlockingIOError:
            return
        except OSError:
            chunk = b""
        if not chunk:
            self.stdout_eof = True
            self._unregister(self.stdout_r)
            return
        self.buffer += chunk
        while True:
            index = self.buffer.find(b"\n")
            if index < 0:
                break
            line = self.buffer[:index]
            self.buffer = self.buffer[index + 1 :]
            self._accept_line(line)
        if len(self.buffer) > MAX_FRAME_BYTES:
            self.checks.expect(False, "OVERSIZED_FRAME")
            self.buffer = b""
            self._unregister(self.stdout_r)

    def _read_stderr(self) -> None:
        try:
            chunk = os.read(self.stderr_r, 4096)
        except BlockingIOError:
            return
        except OSError:
            chunk = b""
        if not chunk:
            self.stderr_eof = True
            self._unregister(self.stderr_r)
            return
        self.stderr_bytes += len(chunk)
        room = MAX_STDERR_BYTES - len(self.stderr_text)
        if room > 0:
            self.stderr_text += chunk[:room]

    def service(self, timeout: float) -> None:
        if not self.selector.get_map():
            pause(timeout)
            return
        for key, _ in self.selector.select(max(0.0, timeout)):
            if key.data == "stdout":
                self._read_stdout()
            else:
                self._read_stderr()

    def read_frame(self, deadline: float) -> dict[str, Any]:
        while not self.frames:
            if self.stdout_eof:
                raise HarnessError("FRAME_EOF")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise HarnessError("FRAME_TIMEOUT")
            self.service(remaining)
        return self.frames.popleft()

    def frames_until(self, identifiers: Sequence[Any], limit: float = FRAME_DEADLINE) -> list[dict[str, Any]]:
        wanted = set(identifiers)
        seen: set[Any] = set()
        collected: list[dict[str, Any]] = []
        deadline = time.monotonic() + limit
        while not wanted <= seen:
            frame = self.read_frame(deadline)
            collected.append(frame)
            identifier = frame.get("id")
            if identifier in wanted:
                seen.add(identifier)
        return collected

    def await_diagnostic(self, expected: bytes, limit: float = FRAME_DEADLINE) -> None:
        """Waits for a fixed diagnostic instead of assuming a quiet window.

        A check that inspects stderr needs the process to have written it, so
        it services the selector until at least the expected number of bytes
        arrived, the stream ended or the deadline passed. The assertions
        afterwards still compare the exact bytes.
        """
        deadline = time.monotonic() + limit
        while len(self.stderr_text) < len(expected) and not self.stderr_eof:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            self.service(min(0.02, remaining))

    def quiet(self, window: float = QUIET_WINDOW) -> None:
        end = time.monotonic() + window
        while time.monotonic() < end:
            self.service(end - time.monotonic())
            if self.frames:
                self.checks.expect(False, "UNEXPECTED_FRAME")
                self.frames.clear()
                return

    # -- writing ------------------------------------------------------------

    def write_bytes(self, payload: bytes, limit: float = FRAME_DEADLINE) -> None:
        if self.stdin_w < 0:
            raise HarnessError("STDIN_CLOSED")
        view = memoryview(payload)
        deadline = time.monotonic() + limit
        while view:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise HarnessError("WRITE_TIMEOUT")
            try:
                _, ready, _ = select.select([], [self.stdin_w], [], remaining)
            except OSError as error:
                raise HarnessError("WRITE_SELECT") from error
            if not ready:
                raise HarnessError("WRITE_TIMEOUT")
            try:
                view = view[os.write(self.stdin_w, view) :]
            except BlockingIOError:
                continue
            except OSError:
                raise HarnessError("STDIN_BROKEN") from None

    def send(self, frames: Sequence[dict[str, Any]], limit: float = FRAME_DEADLINE) -> None:
        self.write_bytes(b"".join(encode(frame) for frame in frames), limit)

    def close_stdin(self) -> None:
        if self.stdin_w >= 0:
            try:
                os.close(self.stdin_w)
            finally:
                self.stdin_w = -1

    # -- observation --------------------------------------------------------

    def pending_output(self) -> int:
        if self.stdout_r < 0:
            return -1
        value = array.array("i", [0])
        try:
            fcntl.ioctl(self.stdout_r, termios.FIONREAD, value, True)
        except OSError:
            return -1
        return value[0]

    def observe_full_pipe(self) -> float:
        end = time.monotonic() + FILL_LIMIT
        while time.monotonic() < end:
            if self.process.poll() is not None:
                raise HarnessError("FILL_EXIT")
            if self.pending_output() == self.capacity:
                return time.monotonic()
            pause(0.002)
        raise HarnessError("FILL_TIMEOUT")

    def hold_full_pipe(self, window: float = HOLD_WINDOW) -> float:
        """Waits with the observed full pipe left exactly as full and unread.

        An outside observer only sees the pending write once the descriptor
        really refuses bytes, and a reader that resumes as soon as it notices
        fullness frees that room before the child retries, so the window has to
        pass with nothing read from stdout: the selector is not serviced here.
        The process is rechecked so a lane that ended early fails here instead
        of in the next read.
        """
        end = time.monotonic() + window
        while True:
            remaining = end - time.monotonic()
            if remaining <= 0:
                return time.monotonic()
            if self.process.poll() is not None:
                raise HarnessError("HOLD_EXIT")
            pause(min(0.005, remaining))

    def wait_exit(self, limit: float) -> tuple[int | None, float]:
        started = time.monotonic()
        while True:
            status = self.process.poll()
            if status is not None:
                return status, time.monotonic() - started
            if time.monotonic() - started >= limit:
                return None, time.monotonic() - started
            pause(0.005)

    def drain(self, limit: float = 1.0) -> None:
        end = time.monotonic() + limit
        while time.monotonic() < end and not (self.stdout_eof and self.stderr_eof):
            self.service(min(0.02, end - time.monotonic()))

    def close_stdout_reader(self) -> None:
        self.stdout_eof = True
        self._unregister(self.stdout_r)
        if self.stdout_r >= 0:
            os.close(self.stdout_r)
            self.stdout_r = -1

    def node_alive(self) -> bool:
        if self.node_pid is None:
            return False
        try:
            os.kill(self.node_pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    def scope_processes(self) -> int:
        return cgroup_processes(self.cgroup)

    def signal_target(self, number: int) -> None:
        if self.node_pid is None:
            raise HarnessError("IDENTITY_NODE_MISSING")
        os.kill(self.node_pid, number)

    # -- teardown -----------------------------------------------------------

    def finish(
        self,
        checks: Checks,
        *,
        status: int = 0,
        stderr: bytes | None = b"",
        limit: float = EXIT_LIMIT,
    ) -> None:
        self.close_stdin()
        code, elapsed = self.wait_exit(limit)
        checks.expect(code is not None, "EXIT_DEADLINE")
        checks.expect(elapsed <= limit, "EXIT_ELAPSED")
        checks.equal(code, status, "EXIT_STATUS")
        self.drain()
        if stderr is not None:
            checks.equal(self.stderr_bytes, len(stderr), "STDERR_BYTES")
            checks.equal(self.stderr_text, stderr, "STDERR_EXACT")
        checks.expect(not self.node_alive(), "RESIDUAL_NODE")
        checks.equal(self.scope_processes(), 0, "RESIDUAL_SCOPE")

    def shutdown(self) -> None:
        self.close_stdin()
        process = self.process
        if process is not None and process.poll() is None:
            if self.node_pid is not None:
                try:
                    os.kill(self.node_pid, signal.SIGKILL)
                except OSError:
                    pass
            try:
                process.kill()
            except OSError:
                pass
        if process is not None:
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        self.drain(0.2)
        for attribute in ("stdout_r", "stderr_r"):
            descriptor = getattr(self, attribute)
            if descriptor is not None and descriptor >= 0:
                self._unregister(descriptor)
                try:
                    os.close(descriptor)
                except OSError:
                    pass
                setattr(self, attribute, -1)
        self.selector.close()


# --- expected envelopes ------------------------------------------------------


def check_application(
    checks: Checks,
    reply: dict[str, Any],
    era: str,
    identifier: Any,
    expected: dict[str, Any],
    prefix: str,
) -> None:
    checks.equal(reply.get("jsonrpc"), "2.0", f"{prefix}_JSONRPC")
    checks.equal(reply.get("id"), identifier, f"{prefix}_ID")
    checks.expect("error" not in reply, f"{prefix}_NO_ERROR")
    result = reply.get("result")
    if not checks.expect(isinstance(result, dict), f"{prefix}_RESULT"):
        return
    if era == "legacy":
        checks.equal(sorted(result), ["content", "structuredContent"], f"{prefix}_KEYS")
        checks.expect("_meta" not in result, f"{prefix}_NO_META")
    else:
        checks.equal(sorted(result), ["_meta", "content", "resultType", "structuredContent"], f"{prefix}_KEYS")
        checks.equal(result.get("resultType"), "complete", f"{prefix}_RESULT_TYPE")
        checks.equal(result.get("_meta"), MODERN_META, f"{prefix}_META")
        checks.expect("ttlMs" not in result and "cacheScope" not in result, f"{prefix}_NO_CACHE_FIELDS")
    content = result.get("content")
    single = isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict)
    if checks.expect(single, f"{prefix}_CONTENT"):
        item = content[0]
        checks.equal(sorted(item), ["text", "type"], f"{prefix}_CONTENT_KEYS")
        checks.equal(item.get("type"), "text", f"{prefix}_CONTENT_TYPE")
        text = item.get("text")
        if checks.expect(isinstance(text, str), f"{prefix}_TEXT"):
            checks.expect(len(text.encode("utf-8")) <= MAX_APPLICATION_BYTES, f"{prefix}_TEXT_BYTES")
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                checks.expect(False, f"{prefix}_TEXT_JSON")
            else:
                checks.equal(parsed, expected, f"{prefix}_TEXT_VALUE")
                checks.equal(text, compact(parsed), f"{prefix}_TEXT_COMPACT")
    checks.equal(result.get("structuredContent"), expected, f"{prefix}_STRUCTURED")
    checks.expect("isError" not in result, f"{prefix}_NO_ERROR_FLAG")


def check_tool_failure(checks: Checks, reply: dict[str, Any], era: str, identifier: Any, prefix: str) -> None:
    checks.equal(reply.get("jsonrpc"), "2.0", f"{prefix}_JSONRPC")
    checks.equal(reply.get("id"), identifier, f"{prefix}_ID")
    checks.expect("error" not in reply, f"{prefix}_NO_PROTOCOL_ERROR")
    result = reply.get("result")
    if not checks.expect(isinstance(result, dict), f"{prefix}_RESULT"):
        return
    if era == "legacy":
        checks.equal(sorted(result), ["content", "isError"], f"{prefix}_KEYS")
    else:
        checks.equal(sorted(result), ["_meta", "content", "isError", "resultType"], f"{prefix}_KEYS")
        checks.equal(result.get("resultType"), "complete", f"{prefix}_RESULT_TYPE")
        checks.equal(result.get("_meta"), MODERN_META, f"{prefix}_META")
    checks.equal(result.get("isError"), True, f"{prefix}_IS_ERROR")
    checks.expect("structuredContent" not in result, f"{prefix}_NO_STRUCTURED")
    content = result.get("content")
    single = isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict)
    if checks.expect(single, f"{prefix}_CONTENT"):
        message = content[0].get("text")
        checks.equal(message, "INVALID_ARGUMENT", f"{prefix}_MESSAGE")
        for rejected in contract.REJECTED_VALUES:
            checks.expect(not isinstance(message, str) or rejected not in message, f"{prefix}_NO_REFLECTION")


def check_protocol_error(
    checks: Checks,
    reply: dict[str, Any],
    identifier: Any,
    code: int,
    message: str,
    prefix: str,
    data: dict[str, Any] | None = None,
) -> None:
    checks.equal(reply.get("jsonrpc"), "2.0", f"{prefix}_JSONRPC")
    checks.equal(reply.get("id"), identifier, f"{prefix}_ID")
    checks.expect("result" not in reply, f"{prefix}_NO_RESULT")
    error = reply.get("error")
    if not checks.expect(isinstance(error, dict), f"{prefix}_ERROR"):
        return
    checks.equal(error.get("code"), code, f"{prefix}_CODE")
    checks.equal(error.get("message"), message, f"{prefix}_MESSAGE")
    if data is None:
        checks.equal(sorted(error), ["code", "message"], f"{prefix}_NO_DATA")
    else:
        checks.equal(sorted(error), ["code", "data", "message"], f"{prefix}_DATA_KEYS")
        checks.equal(error.get("data"), data, f"{prefix}_DATA")
        checks.equal(sorted(error.get("data") or {}), sorted(data), f"{prefix}_DATA_FIELDS")


def check_tools(
    checks: Checks,
    reply: dict[str, Any],
    era: str,
    identifier: Any,
    prefix: str,
) -> list[dict[str, Any]]:
    checks.equal(reply.get("jsonrpc"), "2.0", f"{prefix}_JSONRPC")
    checks.equal(reply.get("id"), identifier, f"{prefix}_ID")
    checks.expect("error" not in reply, f"{prefix}_NO_ERROR")
    result = reply.get("result")
    if not checks.expect(isinstance(result, dict), f"{prefix}_RESULT"):
        return []
    if era == "legacy":
        checks.equal(sorted(result), ["tools"], f"{prefix}_KEYS")
        checks.expect("_meta" not in result, f"{prefix}_NO_META")
    else:
        checks.equal(sorted(result), ["_meta", "cacheScope", "resultType", "tools", "ttlMs"], f"{prefix}_KEYS")
        checks.equal(result.get("resultType"), "complete", f"{prefix}_RESULT_TYPE")
        checks.equal(result.get("ttlMs"), 0, f"{prefix}_TTL")
        checks.equal(result.get("cacheScope"), "private", f"{prefix}_CACHE_SCOPE")
        checks.equal(result.get("_meta"), MODERN_META, f"{prefix}_META")
    checks.expect("nextCursor" not in result, f"{prefix}_NO_CURSOR")
    tools = result.get("tools")
    if not checks.expect(isinstance(tools, list), f"{prefix}_TOOLS"):
        return []
    checks.equal(
        [tool.get("name") if isinstance(tool, dict) else None for tool in tools],
        TOOL_NAMES,
        f"{prefix}_NAMES",
    )
    checks.equal(len(tools), len(TOOL_NAMES), f"{prefix}_COUNT")
    return tools


def check_discovery(checks: Checks, reply: dict[str, Any], identifier: Any, prefix: str) -> None:
    checks.equal(reply.get("jsonrpc"), "2.0", f"{prefix}_JSONRPC")
    checks.equal(reply.get("id"), identifier, f"{prefix}_ID")
    checks.expect("error" not in reply, f"{prefix}_NO_ERROR")
    result = reply.get("result")
    if not checks.expect(isinstance(result, dict), f"{prefix}_RESULT"):
        return
    checks.equal(
        sorted(result),
        ["_meta", "cacheScope", "capabilities", "resultType", "supportedVersions", "ttlMs"],
        f"{prefix}_KEYS",
    )
    checks.equal(result.get("supportedVersions"), [MODERN_REVISION], f"{prefix}_VERSIONS")
    checks.equal(result.get("capabilities"), ADVERTISED_CAPABILITIES, f"{prefix}_CAPABILITIES")
    checks.equal(result.get("resultType"), "complete", f"{prefix}_RESULT_TYPE")
    checks.equal(result.get("ttlMs"), 0, f"{prefix}_TTL")
    checks.equal(result.get("cacheScope"), "private", f"{prefix}_CACHE_SCOPE")
    checks.equal(result.get("_meta"), MODERN_META, f"{prefix}_META")
    checks.expect("instructions" not in result, f"{prefix}_NO_INSTRUCTIONS")


def check_legacy_initialization(
    checks: Checks,
    reply: dict[str, Any],
    identifier: Any,
    prefix: str,
) -> None:
    """One legacy handshake result: the pinned revision, identity and capability."""
    checks.equal(reply.get("jsonrpc"), "2.0", f"{prefix}_JSONRPC")
    checks.equal(reply.get("id"), identifier, f"{prefix}_ID")
    checks.expect("error" not in reply, f"{prefix}_NO_ERROR")
    result = reply.get("result")
    if not checks.expect(isinstance(result, dict), f"{prefix}_RESULT"):
        return
    checks.equal(sorted(result), ["capabilities", "protocolVersion", "serverInfo"], f"{prefix}_KEYS")
    checks.equal(result.get("protocolVersion"), LEGACY_REVISION, f"{prefix}_VERSION")
    checks.equal(result.get("capabilities"), ADVERTISED_CAPABILITIES, f"{prefix}_CAPABILITIES")
    checks.equal(result.get("serverInfo"), SERVER_IDENTITY, f"{prefix}_IDENTITY")
    checks.expect("_meta" not in result, f"{prefix}_NO_META")


# --- oracle ------------------------------------------------------------------


class Oracle:
    """Neutral calls into the independent contract oracle."""

    def __init__(self, document: dict[str, Any]) -> None:
        self.document = document
        self.failures = 0
        self.digests: list[str] = []

    def verify(self, checks: Checks, tools: list[dict[str, Any]], applications: list[dict[str, Any]]) -> None:
        calls = [
            {
                "name": name,
                "arguments": arguments,
                "result": {
                    "content": result.get("content"),
                    "structuredContent": result.get("structuredContent"),
                },
            }
            for (name, arguments), result in zip(contract.SUCCESS_CALLS, applications)
        ]
        found: list[str] = []
        try:
            found.extend(contract.check_source(self.document))
            found.extend(contract.check_fixture(self.document))
            found.extend(contract.check_descriptors(tools))
            found.extend(contract.check_operation_root(tools))
            found.extend(contract.check_calls({"calls": calls}, tools))
        except Exception as error:  # a record the oracle cannot even parse
            checks.expect(False, f"ORACLE_UNUSABLE_{type(error).__name__.upper()}")
            self.failures += 1
            return
        self.failures += len(found)
        for message in found:
            self.digests.append(hashlib.sha256(message.encode("utf-8")).hexdigest()[:16])
        checks.expect(not found, "ORACLE_FAILURES")


# --- harness -----------------------------------------------------------------


class Harness:
    def __init__(self, launcher: Path, oracle: Oracle) -> None:
        self.launcher = launcher
        self.oracle = oracle
        self.cases: list[dict[str, Any]] = []
        self.identities: list[dict[str, Any]] = []
        self.legacy_tools: list[dict[str, Any]] = []
        self.legacy_applications: list[dict[str, Any]] = []
        self.modern_tools: list[dict[str, Any]] = []
        self.modern_applications: list[dict[str, Any]] = []

    def open(self, checks: Checks) -> Wire:
        wire = Wire(self.launcher, checks)
        try:
            verify_identity(checks, wire.identity)
        except BaseException:
            wire.shutdown()
            raise
        self.identities.append(wire.identity)
        return wire

    def run(self, name: str, body: Callable[[Checks], None]) -> None:
        checks = Checks(name)
        try:
            body(checks)
        except HarnessError as error:
            checks.failures.append(f"{name}:{error.code}")
        except Exception as error:  # every other fault is reported, never skipped
            checks.failures.append(f"{name}:UNEXPECTED_{type(error).__name__.upper()}")
        self.cases.append(
            {
                "name": name,
                "status": "pass" if not checks.failures else "fail",
                "responses": checks.responses,
                "checks": checks.count,
                "digest": checks.digest,
                "failures": checks.failures,
                "notes": checks.notes,
            }
        )

    def _session(self, checks: Checks, body: Callable[[Wire, Checks], None]) -> None:
        wire = self.open(checks)
        try:
            body(wire, checks)
        finally:
            wire.shutdown()

    # -- catalog lanes ------------------------------------------------------

    def case_legacy_catalog(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([initialize(1)])
            check_legacy_initialization(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                1,
                "LEGACY_INIT",
            )

            wire.send([initialized(), request(2, "tools/list")])
            tools = check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "legacy", 2, "LEGACY_LIST")
            wire.send(catalog_frames(3, "legacy"))
            applications = []
            for offset, expected in enumerate(expected_applications()):
                reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
                check_application(checks, reply, "legacy", 3 + offset, expected, f"LEGACY_CALL_{offset}")
                applications.append(neutral(reply.get("result") or {}))
            wire.quiet()
            self.legacy_tools = tools
            self.legacy_applications = applications
            checks.digest = digest_of(applications)
            self.oracle.verify(checks, tools, applications)
            checks.equal(checks.responses, 8, "LEGACY_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_legacy_ping_before_initialized(self, checks: Checks) -> None:
        """A claim-less ping inside the legacy exchange is answered, correlated `{}`."""

        def body(wire: Wire, checks: Checks) -> None:
            wire.send([initialize(1)])
            check_legacy_initialization(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                1,
                "PING_INIT",
            )
            # The liveness request belongs to the handshake window and the
            # binding requires an empty success result, before the client has
            # sent notifications/initialized.
            wire.send([request(2, "ping")])
            checks.equal(
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                {"jsonrpc": "2.0", "id": 2, "result": {}},
                "PING_EARLY_RESULT",
            )
            wire.send([initialized(), request(3, "tools/list")])
            check_tools(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                "legacy",
                3,
                "PING_LIST",
            )
            wire.quiet()
            checks.equal(checks.responses, 3, "PING_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_legacy_future_version(self, checks: Checks) -> None:
        """A well-formed future date opens the legacy path and is counter-offered."""

        def body(wire: Wire, checks: Checks) -> None:
            wire.send([initialize(1, FUTURE_REVISION)])
            check_legacy_initialization(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                1,
                "FUTURE_INIT",
            )
            wire.send([initialized(), request(2, "tools/list")])
            check_tools(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                "legacy",
                2,
                "FUTURE_LIST",
            )
            wire.quiet()
            checks.equal(checks.responses, 2, "FUTURE_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def _modern_catalog(self, checks: Checks, prefix: str, reference: bool) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(1, "server/discover")])
            check_discovery(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), 1, f"{prefix}_DISCOVER")
            wire.send([modern(2, "tools/list")])
            tools = check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 2, f"{prefix}_LIST")
            wire.send(catalog_frames(3, "modern"))
            applications = []
            for offset, expected in enumerate(expected_applications()):
                reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
                check_application(checks, reply, "modern", 3 + offset, expected, f"{prefix}_CALL_{offset}")
                applications.append(neutral(reply.get("result") or {}))
            wire.quiet()
            checks.equal(tools, self.legacy_tools, f"{prefix}_ERA_PARITY")
            checks.equal(applications, self.legacy_applications, f"{prefix}_RESULT_PARITY")
            checks.digest = digest_of(applications)
            self.oracle.verify(checks, tools, applications)
            if reference:
                self.modern_tools = tools
                self.modern_applications = applications
            else:
                checks.equal(tools, self.modern_tools, f"{prefix}_RESTART_PARITY")
                checks.equal(applications, self.modern_applications, f"{prefix}_RESTART_RESULT_PARITY")
            checks.equal(checks.responses, 8, f"{prefix}_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_modern_catalog(self, checks: Checks) -> None:
        self._modern_catalog(checks, "MODERN", reference=True)

    def case_modern_restart(self, checks: Checks) -> None:
        self._modern_catalog(checks, "RESTART", reference=False)

    def case_modern_inline_first(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            name, arguments = contract.SUCCESS_CALLS[-1]
            wire.send([call_frame(1, "modern", name, arguments)])
            reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            check_application(
                checks,
                reply,
                "modern",
                1,
                contract.expected_application(name, arguments),
                "INLINE_CALL",
            )
            wire.send([modern(2, "server/discover")])
            check_discovery(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), 2, "INLINE_DISCOVER")
            wire.send([modern(3, "tools/list")])
            tools = check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 3, "INLINE_LIST")
            checks.equal(tools, self.modern_tools, "INLINE_TOOLS_PARITY")
            wire.send(catalog_frames(4, "modern"))
            applications = []
            for offset, expected in enumerate(expected_applications()):
                reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
                check_application(checks, reply, "modern", 4 + offset, expected, f"INLINE_SEQUENCE_{offset}")
                applications.append(neutral(reply.get("result") or {}))
            wire.quiet()
            checks.equal(applications, self.modern_applications, "INLINE_RESULTS_PARITY")
            checks.digest = digest_of(applications)
            self.oracle.verify(checks, tools, applications)
            checks.equal(checks.responses, 9, "INLINE_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_modern_listen(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(7, "subscriptions/listen", {"notifications": {"toolsListChanged": True}})])
            acknowledgement = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            checks.equal(
                acknowledgement,
                {
                    "jsonrpc": "2.0",
                    "method": "notifications/subscriptions/acknowledged",
                    "params": {"notifications": {}, "_meta": {SUBSCRIPTION_KEY: 7}},
                },
                "LISTEN_ACKNOWLEDGEMENT",
            )
            completion = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            checks.equal(
                completion,
                {
                    "jsonrpc": "2.0",
                    "id": 7,
                    "result": {
                        "resultType": "complete",
                        "_meta": {SUBSCRIPTION_KEY: 7, SERVER_INFO_KEY: SERVER_IDENTITY},
                    },
                },
                "LISTEN_COMPLETION",
            )
            checks.expect(
                isinstance(completion.get("id"), int) and not isinstance(completion.get("id"), bool),
                "LISTEN_ID_TYPE",
            )

            wire.send([modern(8, "server/discover"), modern(9, "tools/list")])
            check_discovery(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), 8, "LISTEN_DISCOVER")
            tools = check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 9, "LISTEN_LIST")
            checks.equal(tools, self.modern_tools, "LISTEN_TOOLS_PARITY")
            name, arguments = contract.SUCCESS_CALLS[-1]
            wire.send([call_frame(10, "modern", name, arguments)])
            reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            check_application(
                checks,
                reply,
                "modern",
                10,
                contract.expected_application(name, arguments),
                "LISTEN_FIXTURE",
            )
            checks.equal(
                reply.get("result", {}).get("structuredContent", {}).get("body", {}).get("access"),
                "empty",
                "LISTEN_FIXTURE_ACCESS",
            )

            wire.send([modern("listen-two", "subscriptions/listen", {"notifications": {}})])
            ack_two = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            done_two = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            checks.equal(
                ack_two.get("params"),
                {"notifications": {}, "_meta": {SUBSCRIPTION_KEY: "listen-two"}},
                "LISTEN_SECOND_ACK",
            )
            checks.equal(done_two.get("id"), "listen-two", "LISTEN_SECOND_ID")
            checks.equal(
                done_two.get("result", {}).get("_meta", {}).get(SUBSCRIPTION_KEY),
                "listen-two",
                "LISTEN_SECOND_META",
            )
            checks.expect(isinstance(done_two.get("id"), str), "LISTEN_SECOND_ID_TYPE")
            wire.quiet()
            checks.equal(checks.responses, 7, "LISTEN_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_version_retry(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            # The same future date in the modern envelope shape is refused
            # exactly: a modern-shaped handshake never reaches the legacy
            # counter-offer.
            wire.send(
                [
                    request(
                        0,
                        "initialize",
                        {
                            "_meta": {VERSION_KEY: FUTURE_REVISION, CAPABILITIES_KEY: {}},
                            "capabilities": {},
                            "clientInfo": {"name": "teekirol-installed-harness", "version": HARNESS_VERSION},
                        },
                    )
                ]
            )
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                0,
                -32022,
                "Unsupported protocol version",
                "RETRY_UNSUPPORTED_INITIALIZE",
                {"requested": FUTURE_REVISION, "supported": SUPPORTED_REVISIONS},
            )
            wire.send(
                [request(1, "server/discover", {"_meta": {VERSION_KEY: UNSUPPORTED_DISCOVERY, CAPABILITIES_KEY: {}}})]
            )
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                1,
                -32022,
                "Unsupported protocol version",
                "RETRY_UNSUPPORTED_DISCOVER",
                {"requested": UNSUPPORTED_DISCOVERY, "supported": SUPPORTED_REVISIONS},
            )
            wire.send([modern(2, "server/discover")])
            check_discovery(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), 2, "RETRY_SUPPORTED_DISCOVER")
            wire.send([modern(3, "tools/list")])
            tools = check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 3, "RETRY_LIST")
            checks.equal(tools, self.modern_tools, "RETRY_TOOLS_PARITY")
            wire.send(catalog_frames(4, "modern"))
            applications = []
            for offset, expected in enumerate(expected_applications()):
                reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
                check_application(checks, reply, "modern", 4 + offset, expected, f"RETRY_CALL_{offset}")
                applications.append(neutral(reply.get("result") or {}))
            checks.equal(applications, self.modern_applications, "RETRY_RESULTS_PARITY")

            wire.send(
                [request(20, "tools/list", {"_meta": {VERSION_KEY: UNSUPPORTED_PINNED, CAPABILITIES_KEY: {}}})]
            )
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                20,
                -32022,
                "Unsupported protocol version",
                "RETRY_POST_PIN",
                {"requested": UNSUPPORTED_PINNED, "supported": SUPPORTED_REVISIONS},
            )
            wire.send([modern(21, "tools/list")])
            check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 21, "RETRY_POST_PIN_RETRY")

            malformed = (
                ("RETRY_MISSING_CAPABILITIES", {VERSION_KEY: MODERN_REVISION}),
                ("RETRY_NONSTRING_VERSION", {VERSION_KEY: 20260728, CAPABILITIES_KEY: {}}),
                ("RETRY_NONDATE_VERSION", {VERSION_KEY: "2027-1-01", CAPABILITIES_KEY: {}}),
            )
            for offset, (prefix, meta) in enumerate(malformed):
                identifier = 30 + offset
                wire.send([request(identifier, "tools/list", {"_meta": meta})])
                check_protocol_error(
                    checks,
                    wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                    identifier,
                    -32602,
                    "Invalid params",
                    prefix,
                )
            name, arguments = contract.SUCCESS_CALLS[-1]
            wire.send([call_frame(40, "modern", name, arguments)])
            check_application(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                "modern",
                40,
                contract.expected_application(name, arguments),
                "RETRY_FINAL_CALL",
            )
            wire.quiet()
            checks.equal(checks.responses, 16, "RETRY_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_slow_reader_drain(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            checks.equal(wire.capacity, PIPE_BYTES, "PIPE_CAPACITY")
            identifiers = list(range(1, SLOW_READER_REQUESTS + 1))
            wire.send([modern(identifier, "tools/list") for identifier in identifiers])
            stalled_at = wire.observe_full_pipe()
            checks.equal(wire.pending_output(), wire.capacity, "PIPE_FULL")
            checks.expect(wire.process.poll() is None, "PIPE_PROCESS_ALIVE")
            # The pipe stays exactly this full and unread for one short window,
            # so the pending write is observable while it is pending; the drain
            # below still starts well inside the resume budget.
            resumed_at = wire.hold_full_pipe(HOLD_WINDOW)
            checks.equal(wire.pending_output(), wire.capacity, "PIPE_FULL_HELD")
            checks.expect(resumed_at - stalled_at >= HOLD_WINDOW, "PIPE_HOLD_WINDOW")
            checks.expect(resumed_at - stalled_at < RESUME_WINDOW, "PIPE_RESUME_WINDOW")
            checks.notes.update(
                {
                    "pipe_capacity": wire.capacity,
                    "held_seconds": round(resumed_at - stalled_at, 4),
                }
            )
            received = 0
            total = 0
            deadline = time.monotonic() + 30.0
            for expected_identifier in identifiers:
                reply = wire.read_frame(deadline)
                checks.equal(reply.get("id"), expected_identifier, "SLOW_ORDER")
                result = reply.get("result") or {}
                checks.equal(result.get("resultType"), "complete", "SLOW_RESULT_TYPE")
                checks.equal(
                    [tool.get("name") for tool in result.get("tools") or []],
                    TOOL_NAMES,
                    "SLOW_TOOLS",
                )
                received += 1
                total += len(encode(reply))
            checks.equal(received, SLOW_READER_REQUESTS, "SLOW_COUNT")
            checks.expect(total > wire.capacity, "SLOW_BYTES_ABOVE_CAPACITY")
            name, arguments = contract.SUCCESS_CALLS[-1]
            wire.send([call_frame(900, "modern", name, arguments)])
            reply = wire.read_frame(time.monotonic() + FRAME_DEADLINE)
            check_application(
                checks,
                reply,
                "modern",
                900,
                contract.expected_application(name, arguments),
                "SLOW_FIXTURE",
            )
            wire.quiet()
            checks.equal(checks.responses, SLOW_READER_REQUESTS + 1, "SLOW_RESPONSE_COUNT")
            checks.digest = digest_of([(reply.get("result") or {}).get("structuredContent")])
            wire.finish(checks)

        self._session(checks, body)

    def case_slow_reader_stall(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            checks.equal(wire.capacity, PIPE_BYTES, "STALL_CAPACITY")
            wire.send([modern(identifier, "tools/list") for identifier in range(1, 17)])
            stalled_at = wire.observe_full_pipe()
            checks.equal(wire.pending_output(), wire.capacity, "STALL_PIPE_FULL")
            code, elapsed = wire.wait_exit(EXIT_LIMIT)
            checks.expect(code is not None, "STALL_EXIT_DEADLINE")
            checks.expect(elapsed <= EXIT_LIMIT, "STALL_EXIT_WITHIN_SECOND")
            checks.expect(time.monotonic() - stalled_at >= STALL_FLOOR, "STALL_DEADLINE_DRIVEN")
            checks.notes.update(
                {
                    "pipe_capacity": wire.capacity,
                    "stalled_seconds": round(time.monotonic() - stalled_at, 4),
                    "exit_seconds": round(elapsed, 4),
                }
            )
            checks.equal(code, 0, "STALL_EXIT_STATUS")
            wire.drain()
            checks.equal(wire.stderr_bytes, len(DIAGNOSTIC_TRANSPORT_FAILURE), "STALL_DIAGNOSTIC_BYTES")
            checks.equal(wire.stderr_text, DIAGNOSTIC_TRANSPORT_FAILURE, "STALL_DIAGNOSTIC")
            checks.expect(not wire.node_alive(), "RESIDUAL_NODE")
            checks.equal(wire.scope_processes(), 0, "RESIDUAL_SCOPE")

        self._session(checks, body)

    def case_tool_failures(self, checks: Checks) -> None:
        cases = (
            ("TOOL_INVALID_ENUM", "teekirol_find_docs", {"topic": "docs"}),
            ("TOOL_EXTRA_KEY", "teekirol_read_doc", {"id": "sdk-read-quickstart", "excerpt": ""}),
            ("TOOL_MISSING_KEY", "teekirol_get_operation", {}),
            ("TOOL_UPPERCASE_ENUM", "teekirol_find_docs", {"topic": "SDK"}),
            ("TOOL_FIXTURE_ENUM", "teekirol_read_fixture", {"fixtureId": "empty"}),
        )

        def body(wire: Wire, checks: Checks) -> None:
            for offset, (prefix, name, arguments) in enumerate(cases):
                identifier = 60 + offset
                wire.send([call_frame(identifier, "modern", name, arguments)])
                check_tool_failure(
                    checks,
                    wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                    "modern",
                    identifier,
                    prefix,
                )
            wire.quiet()
            checks.equal(checks.responses, len(cases), "TOOL_FAILURE_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_rpc_failures(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(70, "tools/ping")])
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                70,
                -32601,
                "Method not found",
                "RPC_UNKNOWN_METHOD",
            )
            wire.send([call_frame(71, "modern", "teekirol_unknown_tool", {})])
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                71,
                -32602,
                "Invalid params",
                "RPC_UNKNOWN_TOOL",
            )
            wire.send(
                [
                    request(
                        72,
                        "tools/call",
                        {"_meta": dict(ENVELOPE), "name": "teekirol_read_fixture", "arguments": "empty"},
                    )
                ]
            )
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                72,
                -32602,
                "Invalid params",
                "RPC_BAD_PARAMETERS",
            )
            wire.send([request(73, "tools/call", {"_meta": dict(ENVELOPE)})])
            check_protocol_error(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                73,
                -32602,
                "Invalid params",
                "RPC_MISSING_TOOL",
            )
            wire.send([modern(74, "tools/list")])
            check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 74, "RPC_RECOVERY")
            wire.quiet()
            checks.equal(checks.responses, 5, "RPC_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_framing(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(80, "tools/list"), modern(81, "tools/list"), modern(82, "tools/list")])
            for identifier in (80, 81, 82):
                check_tools(
                    checks,
                    wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                    "modern",
                    identifier,
                    f"COALESCED_{identifier}",
                )
            payload = encode(modern(83, "tools/list"))
            wire.write_bytes(payload[:5])
            wire.quiet(0.1)
            wire.write_bytes(payload[5:])
            check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 83, "FRAGMENTED_BODY")
            payload = encode(modern(84, "tools/list"))
            wire.write_bytes(payload[:-1])
            wire.quiet(0.1)
            wire.write_bytes(payload[-1:])
            check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 84, "FRAGMENTED_LF")
            wire.send([modern(85, "server/discover")])
            check_discovery(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), 85, "FRAMING_DISCOVER")
            wire.quiet()
            checks.equal(checks.responses, 6, "FRAMING_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_corrupt_frame(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.write_bytes(b'{"jsonrpc":"2.0","id":90,\n')
            wire.write_bytes(b"not a frame\n")
            wire.await_diagnostic(DIAGNOSTIC_INVALID_FRAME)
            wire.quiet(0.1)
            checks.equal(checks.responses, 0, "CORRUPT_NO_REPLY")
            checks.equal(wire.stderr_text, DIAGNOSTIC_INVALID_FRAME, "CORRUPT_DIAGNOSTIC")
            wire.send([modern(91, "tools/list")])
            check_tools(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), "modern", 91, "CORRUPT_RECOVERY")
            wire.write_bytes(b"{]\n")
            wire.await_diagnostic(DIAGNOSTIC_INVALID_FRAME)
            wire.quiet(0.1)
            checks.equal(checks.responses, 1, "CORRUPT_BOUNDED_RESPONSES")
            checks.equal(wire.stderr_bytes, len(DIAGNOSTIC_INVALID_FRAME), "CORRUPT_BOUNDED_DIAGNOSTIC")
            wire.finish(checks, stderr=DIAGNOSTIC_INVALID_FRAME)

        self._session(checks, body)

    def case_input_overflow(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            outcome = "complete"
            try:
                wire.write_bytes(b"x" * (1024 * 1024 + 65536), limit=5.0)
            except HarnessError as error:
                outcome = error.code
            checks.expect(outcome in {"complete", "STDIN_BROKEN"}, "OVERFLOW_INPUT_PATH")
            code, elapsed = wire.wait_exit(EXIT_LIMIT)
            checks.expect(code is not None, "OVERFLOW_EXIT_DEADLINE")
            checks.expect(elapsed <= EXIT_LIMIT, "OVERFLOW_EXIT_WITHIN_SECOND")
            checks.equal(code, 0, "OVERFLOW_EXIT_STATUS")
            wire.drain()
            checks.equal(wire.stderr_text, DIAGNOSTIC_INVALID_FRAME, "OVERFLOW_DIAGNOSTIC")
            checks.equal(checks.responses, 0, "OVERFLOW_NO_REPLY")
            checks.expect(not wire.node_alive(), "RESIDUAL_NODE")
            checks.equal(wire.scope_processes(), 0, "RESIDUAL_SCOPE")

        self._session(checks, body)

    def case_queued_cancellation(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            name, arguments = contract.SUCCESS_CALLS[-1]
            wire.send([modern(100, "tools/list"), modern(101, "tools/list"), modern(102, "tools/list")])
            stalled_at = wire.observe_full_pipe()
            checks.equal(wire.pending_output(), wire.capacity, "CANCEL_PIPE_FULL")
            wire.send(
                [
                    call_frame(200, "modern", name, arguments),
                    call_frame(201, "modern", name, arguments),
                ]
            )
            wire.send([cancelled(200)])
            pause(CANCEL_SETTLE)
            checks.expect(time.monotonic() - stalled_at < RESUME_WINDOW, "CANCEL_RESUME_WINDOW")
            identifiers = [100, 101, 102, 201]
            frames = wire.frames_until(identifiers)
            observed = [frame.get("id") for frame in frames]
            checks.equal(observed, identifiers, "CANCEL_ORDER")
            checks.expect(200 not in observed, "CANCEL_SUPPRESSED")
            for index, identifier in enumerate((100, 101, 102)):
                check_tools(checks, frames[index], "modern", identifier, f"CANCEL_PRIOR_{identifier}")
            check_application(
                checks,
                frames[-1],
                "modern",
                201,
                contract.expected_application(name, arguments),
                "CANCEL_SUCCESSOR",
            )
            wire.send([cancelled(100), modern(300, "tools/list")])
            check_tools(
                checks,
                wire.read_frame(time.monotonic() + FRAME_DEADLINE),
                "modern",
                300,
                "CANCEL_COMPLETED_IGNORED",
            )
            wire.quiet()
            checks.equal(checks.responses, 5, "CANCEL_RESPONSE_COUNT")
            wire.finish(checks)

        self._session(checks, body)

    def case_eof_pending_work(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(identifier, "tools/list") for identifier in range(1, 13)])
            wire.close_stdin()
            code, elapsed = wire.wait_exit(EXIT_LIMIT)
            checks.expect(code is not None, "EOF_EXIT_DEADLINE")
            checks.expect(elapsed <= EXIT_LIMIT, "EOF_EXIT_WITHIN_SECOND")
            checks.equal(code, 0, "EOF_EXIT_STATUS")
            wire.drain()
            checks.equal(wire.stderr_bytes, 0, "EOF_STDERR_SILENT")
            checks.expect(not wire.node_alive(), "RESIDUAL_NODE")
            checks.equal(wire.scope_processes(), 0, "RESIDUAL_SCOPE")

        self._session(checks, body)

    def case_broken_stdout(self, checks: Checks) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(identifier, "tools/list") for identifier in range(1, 9)])
            wire.observe_full_pipe()
            wire.close_stdout_reader()
            code, elapsed = wire.wait_exit(EXIT_LIMIT)
            checks.expect(code is not None, "BROKEN_EXIT_DEADLINE")
            checks.expect(elapsed <= EXIT_LIMIT, "BROKEN_EXIT_WITHIN_SECOND")
            checks.equal(code, 0, "BROKEN_EXIT_STATUS")
            wire.drain()
            checks.equal(wire.stderr_text, DIAGNOSTIC_TRANSPORT_FAILURE, "BROKEN_DIAGNOSTIC")
            checks.equal(wire.stderr_bytes, len(DIAGNOSTIC_TRANSPORT_FAILURE), "BROKEN_DIAGNOSTIC_BYTES")
            checks.expect(not wire.node_alive(), "RESIDUAL_NODE")
            checks.equal(wire.scope_processes(), 0, "RESIDUAL_SCOPE")

        self._session(checks, body)

    def _signal_case(self, checks: Checks, number: int, prefix: str) -> None:
        def body(wire: Wire, checks: Checks) -> None:
            wire.send([modern(1, "server/discover")])
            check_discovery(checks, wire.read_frame(time.monotonic() + FRAME_DEADLINE), 1, f"{prefix}_DISCOVER")
            checks.expect(wire.node_pid is not None, f"{prefix}_NODE_PID")
            wire.signal_target(number)
            code, elapsed = wire.wait_exit(EXIT_LIMIT)
            checks.expect(code is not None, f"{prefix}_EXIT_DEADLINE")
            checks.expect(elapsed <= EXIT_LIMIT, f"{prefix}_EXIT_WITHIN_SECOND")
            checks.equal(code, 0, f"{prefix}_EXIT_STATUS")
            wire.drain()
            checks.equal(wire.stderr_bytes, 0, f"{prefix}_STDERR_SILENT")
            checks.expect(not wire.node_alive(), "RESIDUAL_NODE")
            checks.equal(wire.scope_processes(), 0, "RESIDUAL_SCOPE")

        self._session(checks, body)

    def case_sigint_shutdown(self, checks: Checks) -> None:
        self._signal_case(checks, signal.SIGINT, "SIGINT")

    def case_sigterm_shutdown(self, checks: Checks) -> None:
        self._signal_case(checks, signal.SIGTERM, "SIGTERM")

    def execute(self) -> None:
        for name in CASE_ORDER:
            self.run(name, getattr(self, f"case_{name}"))

    def summary(self) -> dict[str, Any]:
        failures = [failure for case in self.cases for failure in case["failures"]]
        executed = {case["name"] for case in self.cases}
        missing = [name for name in CASE_ORDER if name not in executed]
        return {
            "harness": HARNESS,
            "version": HARNESS_VERSION,
            "status": "pass" if not failures and not missing else "fail",
            "cases": self.cases,
            "case_order": list(CASE_ORDER),
            "case_count": len(self.cases),
            "missing_cases": missing,
            "passed_cases": [case["name"] for case in self.cases if case["status"] == "pass"],
            "failed_cases": [case["name"] for case in self.cases if case["status"] != "pass"],
            "failures": failures,
            "responses": sum(case["responses"] for case in self.cases),
            "identities": self.identities,
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Independent installed-wire harness for the Teekirol MCP preview.")
    parser.add_argument("--launcher", required=True, help="fixed supervisor launcher for the installed executable")
    parser.add_argument("--openapi", required=True, help="pinned OpenAPI document for the contract oracle")
    parser.add_argument("--evidence", required=True, help="directory for the redacted evidence file")
    args = parser.parse_args(argv)

    launcher = Path(args.launcher)
    evidence = Path(args.evidence)
    try:
        document = contract.load_source(Path(args.openapi))
    except (OSError, ValueError) as error:
        summary: dict[str, Any] = {
            "harness": HARNESS,
            "version": HARNESS_VERSION,
            "status": "fail",
            "cases": [],
            "missing_cases": list(CASE_ORDER),
            "failures": [f"source:{type(error).__name__.upper()}"],
            "oracle": {"versions": contract.versions()},
        }
    else:
        oracle = Oracle(document)
        harness = Harness(launcher, oracle)
        harness.execute()
        summary = harness.summary()
        summary["oracle"] = {
            "versions": contract.versions(),
            "source_sha256": document.get("__source_sha256__"),
            "pinned_sha256": contract.SOURCE["sha256"],
            "pinned_blob": contract.SOURCE["blob"],
            "findings": oracle.failures,
            "finding_digests": oracle.digests[:16],
        }
        summary["launcher_sha256"] = hashlib.sha256(launcher.read_bytes()).hexdigest() if launcher.is_file() else None
        summary["package"] = {"name": SERVER_IDENTITY["name"], "version": SERVER_IDENTITY["version"]}

    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / "installed-wire.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    for case in summary["cases"]:
        print(f"{case['status']:4} {case['name']:22} responses={case['responses']:3} checks={case['checks']:3}")
    print(
        f"status {summary['status']}; cases={summary.get('case_count', 0)}; "
        f"responses={summary.get('responses', 0)}; oracle findings={summary.get('oracle', {}).get('findings')}"
    )
    for failure in summary["failures"]:
        print(f"  - {failure}")
    return 0 if summary["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
