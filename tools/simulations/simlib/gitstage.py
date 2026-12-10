"""Read allowlisted blobs of one exact commit, with no checkout and no candidate program.

Only trusted Git plumbing runs here, with replacement objects, hooks, filters, optional
locks, lazy fetching and every transport protocol turned off. The allowlist is a list of
literal paths: no pattern is expanded, so a commit cannot add an asset the approval never
named, and a path that is a symlink, a submodule or an executable file is refused rather
than staged.

Git is never asked about the rest of the candidate tree. `ls-tree` is limited to the
allowlisted pathspecs, and each name is then size-, type- and id-checked with one
`cat-file --batch-check` call before `cat-file --batch` is allowed to emit any bytes, so an
oversized object is refused before it is read. Every frame is bounded, its header must
repeat the facts that were just checked, and each blob's content is re-hashed to the object
id Git reported. Trusted Git's raw stderr is discarded rather than read, so no host path or
object name from a failed plumbing call can reach a report.

One monotonic batch deadline and one cancellation marker cover every command and every
staged write, so a producer that stops writing cannot hold the operator past the run's own
bound, and a partial tree is removed rather than left behind.

Staged files are written inside a private directory and only then stripped of write access,
and an executable candidate file is staged as a plain data file: the worker loads Python
modules and never executes a staged program.
"""

from __future__ import annotations

import errno
import hashlib
import os
import re
import select
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .fsx import HarnessError, destroy_private_dir, digest_of_manifest, ensure_private_dir, write_file

HEX = set("0123456789abcdef")
OBJECT_ID = re.compile(r"^[0-9a-f]{40}$")
GLOB_CHARACTERS = frozenset("*?[]{}!")
MAX_TREE_BYTES = 4 * 1024 * 1024
MAX_BATCH_CHECK_BYTES = 1 * 1024 * 1024
MAX_TREE_ENTRIES = 4096
MAX_FILE_BYTES = 1024 * 1024
MAX_TOTAL_BYTES = 8 * 1024 * 1024
READ_CHUNK_BYTES = 64 * 1024
GIT_SECONDS = 60
#: How long one non-blocking read waits for the next chunk before it re-checks the deadline
#: and the cancellation marker.
POLL_SECONDS = 0.05
#: How long one stop waits for a killed child to be reaped before it stops waiting at all.
REAP_SECONDS = 5
ALLOWED_MODES = frozenset({"100644", "100755"})
#: The only candidate-specific allocation an approval may carry: two literal module paths, the
#: one mode they are accepted at and the exact commit they are accepted for. A candidate that
#: is any other commit is staged with the baseline allowlist alone.
ALLOCATION_PATHS = (
    "apps/ai-service/app/candidates.py",
    "apps/ai-service/app/boundary.py",
)
ALLOCATION_MODE = "100644"
ALLOCATION_FIELDS = frozenset({"schemaVersion", "kind", "candidateSha", "entries"})
ALLOCATION_ENTRY_FIELDS = frozenset({"path", "mode", "blobSha"})


@dataclass(frozen=True)
class StagedTree:
    """Where one group of candidate blobs landed, and what it contains."""

    root: Path
    files: dict[str, str]
    digest: str


@dataclass(frozen=True)
class CandidateAllocation:
    """The closed candidate-specific allocation an installed approval may carry."""

    commit: str
    paths: tuple[str, ...]
    expected: dict[str, tuple[str, str]]


def _git_blob_id(content: bytes) -> str:
    digest = hashlib.sha1()
    digest.update(b"blob " + str(len(content)).encode("ascii") + b"\0")
    digest.update(content)
    return digest.hexdigest()


class TrustedGit:
    def __init__(
        self,
        binary: str,
        repository: str,
        *,
        home: Path,
        deadline: float | None = None,
        cancelled: Callable[[], bool] | None = None,
    ) -> None:
        self.binary = binary
        self.repository = repository
        self.home = home
        #: The scheduler's one monotonic batch deadline and cancellation marker, shared with
        #: staging so a stalled producer or a real signal bounds the Git reads and writes too.
        self.deadline = deadline
        self.cancelled = cancelled

    # -- bounds ------------------------------------------------------------

    def check_bounds(self) -> None:
        """Refuse to start or continue work once the run has to stop."""
        if self.cancelled is not None and self.cancelled():
            raise HarnessError("trusted Git was cancelled")
        if self.deadline is not None and time.monotonic() >= self.deadline:
            raise HarnessError("trusted Git exceeded the batch deadline")

    def _refuse_if_stopped(self, read_deadline: float) -> None:
        self.check_bounds()
        if time.monotonic() >= read_deadline:
            raise HarnessError("trusted Git exceeded its read bound")

    def _poll_seconds(self, read_deadline: float) -> float:
        limit = read_deadline
        if self.deadline is not None:
            limit = min(limit, self.deadline)
        return max(0.0, min(POLL_SECONDS, limit - time.monotonic()))

    def _environment(self) -> dict[str, str]:
        return {
            "PATH": "/usr/bin:/bin",
            "HOME": str(self.home),
            "LC_ALL": "C",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_NO_REPLACE_OBJECTS": "1",
            "GIT_NO_LAZY_FETCH": "1",
            "GIT_ALLOW_PROTOCOL": "",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_ASKPASS": "/bin/false",
            "GIT_PAGER": "/bin/cat",
        }

    def _command(self, arguments: list[str]) -> list[str]:
        return [
            self.binary,
            "--no-replace-objects",
            "--no-optional-locks",
            "-C",
            self.repository,
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.attributesFile=/dev/null",
            "-c",
            "protocol.allow=never",
            *arguments,
        ]


    def _nonblocking(self, stream: Any, what: str) -> int:
        """The descriptor of a pipe this run owns, or a refusal instead of a blocking wait."""
        try:
            descriptor = stream.fileno()
        except (OSError, ValueError) as error:
            raise HarnessError(f"trusted Git gave no usable {what} stream") from error
        try:
            os.set_blocking(descriptor, False)
        except OSError as error:
            # A pipe that cannot be made non-blocking could hold this thread past the batch
            # deadline, so the run stops here instead of waiting on it.
            raise HarnessError(f"trusted Git {what} could not be made non-blocking: {error.errno}") from error
        return descriptor

    def _close_stream(self, stream: Any) -> None:
        """Close one pipe end this run opened; closing it twice is harmless."""
        if stream is None:
            return
        try:
            stream.close()
        except (OSError, ValueError):
            pass

    def _wait_ready(
        self, read_descriptor: int | None, write_descriptor: int | None, read_deadline: float
    ) -> None:
        """One bounded slice of waiting, so cancellation and the deadline are re-checked."""
        window = self._poll_seconds(read_deadline)
        if window <= 0:
            return
        readable = [read_descriptor] if read_descriptor is not None else []
        writable = [write_descriptor] if write_descriptor is not None else []
        try:
            select.select(readable, writable, [], window)
        except OSError as error:
            raise HarnessError(f"trusted Git output was not readable: {error.errno}") from error

    def _await_exit(self, process: subprocess.Popen, read_deadline: float, arguments: list[str]) -> int:
        """With no stream left, completion is polled against cancellation and the deadline."""
        while True:
            self.check_bounds()
            if time.monotonic() >= read_deadline:
                raise HarnessError(f"trusted Git exceeded its bound: {arguments[0]}")
            status = process.poll()
            if status is not None:
                return status
            try:
                process.wait(timeout=self._poll_seconds(read_deadline))
            except subprocess.TimeoutExpired:
                continue

    def _run(self, arguments: list[str], *, stdin: bytes | None = None, limit: int = MAX_TREE_BYTES) -> bytes:
        """Run one plumbing command in this thread, inside one monotonic batch bound.

        The request bytes and the answer are moved by the same owning thread, never by a
        helper: both pipes are non-blocking and `select` waits one short slice at a time, so
        every slice re-checks the run's cancellation marker and the batch deadline. A child
        that stops reading the request cannot hold this thread, and a child that has closed
        its output without exiting is polled - never waited on without a bound. The bytes are
        counted as they arrive, so an oversized answer is refused instead of buffered first.
        On any stop the pipes are closed, the child is killed and reaped for a bounded time,
        and stderr stays on the null device, so a plumbing failure is reported by its exit
        status and never by its own text.
        """
        self.check_bounds()
        started = time.monotonic()
        read_deadline = started + GIT_SECONDS
        try:
            process = subprocess.Popen(
                self._command(arguments),
                stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                env=self._environment(),
            )
        except (OSError, subprocess.SubprocessError) as error:
            raise HarnessError(f"trusted Git could not run: {type(error).__name__}") from error
        chunks: list[bytes] = []
        received = 0
        status = -1
        pending = stdin if stdin is not None else b""
        read_descriptor: int | None = None
        write_descriptor: int | None = None
        try:
            if process.stdout is None:  # pragma: no cover - the pipe was requested
                raise HarnessError("trusted Git produced no readable stream")
            read_descriptor = self._nonblocking(process.stdout, "output")
            if stdin is not None and process.stdin is not None:
                write_descriptor = self._nonblocking(process.stdin, "request")
            while read_descriptor is not None or write_descriptor is not None:
                self._refuse_if_stopped(read_deadline)
                ready = False
                if write_descriptor is not None:
                    try:
                        written = os.write(write_descriptor, pending)
                        ready = True
                    except (BlockingIOError, InterruptedError):
                        written = 0
                    except OSError as error:
                        if error.errno != errno.EPIPE:
                            raise HarnessError(f"trusted Git stopped reading its request: {error.errno}") from error
                        # The child closed its own end: its exit status decides the outcome.
                        written = 0
                        pending = b""
                    if written:
                        pending = pending[written:]
                    if not pending:
                        # The child is given its end-of-file before its answer is read.
                        self._close_stream(process.stdin)
                        write_descriptor = None
                if read_descriptor is not None:
                    try:
                        chunk = os.read(read_descriptor, READ_CHUNK_BYTES)
                        ready = True
                    except (BlockingIOError, InterruptedError):
                        chunk = None
                    except OSError as error:
                        raise HarnessError(f"trusted Git closed its output: {error.errno}") from error
                    if chunk is not None:
                        if not chunk:
                            self._close_stream(process.stdout)
                            read_descriptor = None
                        else:
                            received += len(chunk)
                            if received > limit:
                                raise HarnessError("trusted Git returned more bytes than the harness accepts")
                            chunks.append(chunk)
                if not ready:
                    self._wait_ready(read_descriptor, write_descriptor, read_deadline)
            status = self._await_exit(process, read_deadline, arguments)
        finally:
            self._close_stream(process.stdin)
            self._close_stream(process.stdout)
            if process.poll() is None:
                try:
                    process.kill()
                except OSError:
                    pass
                try:
                    process.wait(timeout=REAP_SECONDS)
                except subprocess.TimeoutExpired:
                    pass
        if status != 0:
            raise HarnessError(f"trusted Git refused {arguments[0]}: {status}")
        return b"".join(chunks)

    def resolve_commit(self, candidate: str) -> str:
        if len(candidate) != 40 or not set(candidate.lower()) <= HEX:
            raise HarnessError("the candidate must be an exact 40-hex commit id")
        output = self._run(["rev-parse", "--verify", "--end-of-options", f"{candidate}^{{commit}}"]).decode().strip()
        if output.lower() != candidate.lower():
            raise HarnessError("the candidate did not resolve to the exact commit named")
        kind = self._run(["cat-file", "-t", candidate]).decode().strip()
        if kind != "commit":
            raise HarnessError("the candidate is not a commit object")
        return output.lower()

    def tree_entries(self, commit: str, paths: list[str]) -> dict[str, tuple[str, str]]:
        """Only the literal allowlisted paths are looked up; no other entry is read."""
        output = self._run(["ls-tree", "-r", "-z", "--full-tree", commit, "--", *paths])
        entries: dict[str, tuple[str, str]] = {}
        for record in output.split(b"\0"):
            if not record:
                continue
            header, _, path = record.partition(b"\t")
            fields = header.split(b" ")
            if len(fields) != 3:
                raise HarnessError("trusted Git returned an unreadable tree entry")
            mode, kind, oid = (field.decode("ascii") for field in fields)
            if kind != "blob":
                raise HarnessError(f"an allowlisted path is not a regular blob: {path.decode('utf-8', 'replace')}")
            if len(entries) >= MAX_TREE_ENTRIES:
                raise HarnessError("the allowlisted tree holds more entries than the harness accepts")
            entries[path.decode("utf-8", "strict")] = (mode, oid)
        return entries

    def blob_facts(self, commit: str, paths: list[str], expected: dict[str, str]) -> dict[str, tuple[str, int]]:
        """Type, id and size of each allowlisted blob, before any content is read."""
        request = _batch_request(commit, paths)
        stream = self._run(["cat-file", "--batch-check"], stdin=request, limit=MAX_BATCH_CHECK_BYTES)
        lines = stream.split(b"\n")
        if len(lines) < len(paths) or any(lines[index] == b"" for index in range(len(paths))):
            raise HarnessError("the batch-check stream ended before every allowlisted path")
        if any(line for line in lines[len(paths) :]):
            raise HarnessError("the batch-check stream answered more objects than were requested")
        facts: dict[str, tuple[str, int]] = {}
        total = 0
        for path, line in zip(paths, lines):
            fields = line.split(b" ")
            oid_text = fields[0].decode("ascii", "replace")
            if len(fields) != 3 or fields[1] != b"blob" or not OBJECT_ID.match(oid_text):
                raise HarnessError(f"{path} is missing or is not a regular blob at this commit")
            size_text = fields[2]
            if not size_text.isdigit():
                raise HarnessError(f"{path} has an unreadable object size")
            length = int(size_text)
            if length > MAX_FILE_BYTES:
                raise HarnessError(f"{path} is larger than the harness accepts for one file")
            total += length
            if total > MAX_TOTAL_BYTES:
                raise HarnessError("the staged candidate bytes exceed the harness bound")
            if expected.get(path) != oid_text:
                raise HarnessError(f"{path} does not match its object id")
            facts[path] = (oid_text, length)
        return facts

    def read_blobs(self, commit: str, facts: dict[str, tuple[str, int]]) -> dict[str, bytes]:
        """Read every checked blob in one bounded `cat-file --batch` call."""
        paths = list(facts)
        request = _batch_request(commit, paths)
        stream = self._run(["cat-file", "--batch"], stdin=request, limit=MAX_TOTAL_BYTES + MAX_TREE_BYTES)
        blobs: dict[str, bytes] = {}
        position = 0
        for path in paths:
            oid, length = facts[path]
            line_end = stream.find(b"\n", position)
            if line_end < 0:
                raise HarnessError(f"the batch stream ended before {path}")
            header = stream[position:line_end].decode("utf-8", "replace")
            position = line_end + 1
            if header != f"{oid} blob {length}":
                raise HarnessError(f"{path} is not framed as the blob that was checked")
            content = stream[position : position + length]
            if len(content) != length or stream[position + length : position + length + 1] != b"\n":
                raise HarnessError(f"{path} is not framed with the size Git reported")
            position += length + 1
            if _git_blob_id(content) != oid:
                raise HarnessError(f"{path} does not match its object id")
            blobs[path] = content
        if position != len(stream):
            raise HarnessError("the batch stream carried more objects than were requested")
        return blobs


def _batch_request(commit: str, paths: list[str]) -> bytes:
    return b"".join(f"{commit}:{path}\n".encode("utf-8") for path in paths)


def _check_literal(path: str) -> str:
    if not path or path.startswith("/") or ".." in path.split("/"):
        raise HarnessError("an allowlisted path must be a relative literal path")
    if any(character in GLOB_CHARACTERS for character in path):
        raise HarnessError("an allowlisted path must not be a pattern")
    return path


def candidate_allocation(record: Any) -> CandidateAllocation | None:
    """Validate the optional allocation record; anything but the approved shape is refused.

    The record names one exact commit and exactly the two literal module paths, each at the one
    accepted mode with its Git blob id. The field set is closed, so an approval cannot use it to
    add a third path, a pattern, another mode or a directory, and a record that is not exactly
    this shape fails closed instead of being read loosely.
    """
    if record is None:
        return None
    if not isinstance(record, dict) or set(record) != ALLOCATION_FIELDS:
        raise HarnessError("the candidate allocation does not carry exactly the approved fields")
    if type(record["schemaVersion"]) is not int or record["schemaVersion"] != 1 or record["kind"] != "candidate_allocation":
        raise HarnessError("the candidate allocation is not a schema version 1 allocation")
    commit = record.get("candidateSha")
    if not isinstance(commit, str) or not OBJECT_ID.fullmatch(commit):
        raise HarnessError("the candidate allocation does not name an exact 40-hex commit")
    entries = record.get("entries")
    if not isinstance(entries, list) or len(entries) != len(ALLOCATION_PATHS):
        raise HarnessError("the candidate allocation does not name exactly the two approved paths")
    expected: dict[str, tuple[str, str]] = {}
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != ALLOCATION_ENTRY_FIELDS:
            raise HarnessError("a candidate allocation entry does not carry exactly the approved fields")
        path = entry.get("path")
        mode = entry.get("mode")
        oid = entry.get("blobSha")
        if path not in ALLOCATION_PATHS or path in expected:
            raise HarnessError("a candidate allocation names a path the harness does not accept")
        if mode != ALLOCATION_MODE:
            raise HarnessError("a candidate allocation names a mode the harness does not accept")
        if not isinstance(oid, str) or not OBJECT_ID.fullmatch(oid):
            raise HarnessError("a candidate allocation entry does not name an exact 40-hex blob")
        expected[path] = (mode, oid)
    if set(expected) != set(ALLOCATION_PATHS):
        raise HarnessError("the candidate allocation does not name both approved paths once")
    return CandidateAllocation(commit=commit, paths=ALLOCATION_PATHS, expected=expected)


def stage_tree(
    *,
    git: TrustedGit,
    commit: str,
    paths: list[str],
    strip_prefix: str,
    destination: Path,
    expected: dict[str, tuple[str, str]] | None = None,
) -> StagedTree:
    wanted = [_check_literal(path) for path in paths]
    if not wanted or len(set(wanted)) != len(wanted):
        raise HarnessError("the allowlist is empty or repeats a path")
    # An approval may pin the exact mode and object id of individual paths. Those pins are read
    # here, checked against the commit's own tree entry before any blob is read or copied, and a
    # pin that names a path this stage does not request is refused rather than ignored.
    pinned: dict[str, tuple[str, str]] = {}
    for pinned_path, facts in (expected or {}).items():
        if not isinstance(facts, tuple) or len(facts) != 2:
            raise HarnessError("a pinned staging fact is not a mode and an object id")
        mode, oid = str(facts[0]), facts[1]
        if mode not in ALLOWED_MODES or not isinstance(oid, str) or not OBJECT_ID.match(oid):
            raise HarnessError("a pinned staging fact is not an accepted mode and object id")
        if pinned_path not in wanted:
            raise HarnessError("a pinned staging fact names a path this stage does not request")
        pinned[pinned_path] = (mode, oid)
    git.check_bounds()
    entries = git.tree_entries(commit, wanted)
    for path in wanted:
        if path not in entries:
            raise HarnessError(f"an allowlisted entry is missing at that commit: {path}")
        mode, oid = entries[path]
        if mode not in ALLOWED_MODES:
            raise HarnessError(f"{path} is not a regular file; symlinks and submodules are refused")
        if not OBJECT_ID.match(oid):
            raise HarnessError(f"{path} has an unreadable object id")
        if path in pinned and pinned[path] != (mode, oid):
            raise HarnessError(f"{path} does not match the approved mode and object id")
    facts = git.blob_facts(commit, wanted, {path: entries[path][1] for path in wanted})
    git.check_bounds()
    blobs = git.read_blobs(commit, facts)
    if set(blobs) != set(wanted):
        raise HarnessError("the batch stream did not cover every allowlisted path")
    # Only a directory this run creates is a directory this run may remove again: a
    # destination that was already there belongs to whoever made it, so a stopped run
    # leaves it in place instead of cleaning up someone else's tree.
    owned = not Path(destination).exists()
    root = ensure_private_dir(destination)
    staged: dict[str, str] = {}
    try:
        for path in wanted:
            # The deadline covers the materialization too: a write loop that outlives the
            # batch is stopped the same way a slow read is.
            git.check_bounds()
            relative = path[len(strip_prefix) :] if path.startswith(strip_prefix) else path
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            write_file(target, blobs[path], mode=0o600)
            staged[relative] = hashlib.sha256(blobs[path]).hexdigest()
        for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
            git.check_bounds()
            for name in filenames:
                os.chmod(Path(dirpath) / name, 0o444)
            os.chmod(Path(dirpath), 0o555)
    except BaseException:
        # A bounded stop never leaves a half-staged tree where the next run can find it, and
        # it never removes a directory this run did not create.
        if owned:
            destroy_private_dir(root)
        raise
    return StagedTree(root=root, files=staged, digest=digest_of_manifest(staged))
