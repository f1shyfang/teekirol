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

Staged files are written inside a private directory and only then stripped of write access,
and an executable candidate file is staged as a plain data file: the worker loads Python
modules and never executes a staged program.
"""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path

from .fsx import HarnessError, digest_of_manifest, ensure_private_dir, write_file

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
ALLOWED_MODES = frozenset({"100644", "100755"})


@dataclass(frozen=True)
class StagedTree:
    """Where one group of candidate blobs landed, and what it contains."""

    root: Path
    files: dict[str, str]
    digest: str


def _git_blob_id(content: bytes) -> str:
    digest = hashlib.sha1()
    digest.update(b"blob " + str(len(content)).encode("ascii") + b"\0")
    digest.update(content)
    return digest.hexdigest()


class TrustedGit:
    def __init__(self, binary: str, repository: str, *, home: Path) -> None:
        self.binary = binary
        self.repository = repository
        self.home = home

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

    def _run(self, arguments: list[str], *, stdin: bytes | None = None, limit: int = MAX_TREE_BYTES) -> bytes:
        """Run one plumbing command with a bounded, incrementally read stdout.

        The bytes are counted as they arrive, so an oversized answer is refused instead of
        being buffered first. stderr goes to the null device: a plumbing failure is reported
        by its exit status, never by its own text.
        """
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
        writer: threading.Thread | None = None
        chunks: list[bytes] = []
        received = 0
        status = -1
        try:
            if stdin is not None and process.stdin is not None:

                def _feed() -> None:
                    try:
                        process.stdin.write(stdin)
                        process.stdin.close()
                    except (OSError, ValueError):
                        pass

                writer = threading.Thread(target=_feed, name="sim-git-stdin", daemon=True)
                writer.start()
            if process.stdout is None:  # pragma: no cover - the pipe was requested
                raise HarnessError("trusted Git produced no readable stream")
            while True:
                chunk = process.stdout.read(READ_CHUNK_BYTES)
                if not chunk:
                    break
                received += len(chunk)
                if received > limit:
                    raise HarnessError("trusted Git returned more bytes than the harness accepts")
                chunks.append(chunk)
            try:
                status = process.wait(timeout=GIT_SECONDS)
            except subprocess.TimeoutExpired as error:
                raise HarnessError(f"trusted Git exceeded its bound: {arguments[0]}") from error
        finally:
            if process.poll() is None:
                process.kill()
                try:
                    process.wait(timeout=GIT_SECONDS)
                except subprocess.TimeoutExpired:
                    pass
            if writer is not None:
                writer.join(timeout=GIT_SECONDS)
            if process.stdout is not None:
                process.stdout.close()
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


def stage_tree(
    *,
    git: TrustedGit,
    commit: str,
    paths: list[str],
    strip_prefix: str,
    destination: Path,
) -> StagedTree:
    wanted = [_check_literal(path) for path in paths]
    if not wanted or len(set(wanted)) != len(wanted):
        raise HarnessError("the allowlist is empty or repeats a path")
    entries = git.tree_entries(commit, wanted)
    for path in wanted:
        if path not in entries:
            raise HarnessError(f"an allowlisted entry is missing at that commit: {path}")
        mode, oid = entries[path]
        if mode not in ALLOWED_MODES:
            raise HarnessError(f"{path} is not a regular file; symlinks and submodules are refused")
        if not OBJECT_ID.match(oid):
            raise HarnessError(f"{path} has an unreadable object id")
    facts = git.blob_facts(commit, wanted, {path: entries[path][1] for path in wanted})
    blobs = git.read_blobs(commit, facts)
    if set(blobs) != set(wanted):
        raise HarnessError("the batch stream did not cover every allowlisted path")
    root = ensure_private_dir(destination)
    staged: dict[str, str] = {}
    for path in wanted:
        relative = path[len(strip_prefix) :] if path.startswith(strip_prefix) else path
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        write_file(target, blobs[path], mode=0o600)
        staged[relative] = hashlib.sha256(blobs[path]).hexdigest()
    for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
        for name in filenames:
            os.chmod(Path(dirpath) / name, 0o444)
        os.chmod(Path(dirpath), 0o555)
    return StagedTree(root=root, files=staged, digest=digest_of_manifest(staged))
