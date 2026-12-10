"""Deterministic digest, JSON and file-mode helpers for the simulation harness.

Every digest in this harness is SHA-256 over an unambiguous byte encoding, so two
components that should agree can be compared without trusting either one. Paths never
reach a report; only these digests and logical identifiers do.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
from collections.abc import Iterable
from pathlib import Path
from typing import Any

CHUNK_BYTES = 1 << 20


class HarnessError(RuntimeError):
    """A condition that must stop the run before any candidate code executes."""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK_BYTES), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tree_manifest(
    root: str | Path, *, skip: Iterable[str] = (), skip_prefixes: Iterable[str] = ()
) -> dict[str, str]:
    """`relative path -> sha256` for every regular file under `root`, sorted."""
    base = Path(root)
    skipped = set(skip)
    prefixes = tuple(skip_prefixes)
    entries: dict[str, str] = {}
    for path in sorted(base.rglob("*")):
        relative = path.relative_to(base).as_posix()
        if relative in skipped or relative.startswith(prefixes):
            continue
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise HarnessError(f"symlink in an approved tree: {relative}")
        if not stat.S_ISREG(info.st_mode):
            continue
        entries[relative] = sha256_file(path)
    return entries


def tree_digest(root: str | Path, *, skip: Iterable[str] = (), skip_prefixes: Iterable[str] = ()) -> str:
    """One digest for a whole tree, over sorted `path\\0sha256` records."""
    digest = hashlib.sha256()
    for relative, file_digest in tree_manifest(root, skip=skip, skip_prefixes=skip_prefixes).items():
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(file_digest.encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest_of_json(value: Any) -> str:
    return sha256_bytes(canonical_json(value).encode("utf-8"))


def digest_of_manifest(entries: dict[str, str]) -> str:
    digest = hashlib.sha256()
    for relative in sorted(entries):
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(entries[relative].encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


def read_regular_file(path: str | Path, *, limit: int) -> bytes:
    """Read a regular file through a descriptor that will not follow a symlink."""
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise HarnessError(f"not a regular file: {Path(path).name}")
        data = b""
        while True:
            chunk = os.read(descriptor, min(CHUNK_BYTES, limit + 1 - len(data)))
            if not chunk:
                break
            data += chunk
            if len(data) > limit:
                raise HarnessError(f"file exceeds {limit} bytes: {Path(path).name}")
    finally:
        os.close(descriptor)
    return data


def load_json_file(path: str | Path, *, limit: int) -> Any:
    return json.loads(read_regular_file(path, limit=limit).decode("utf-8"))


def write_file(path: str | Path, data: bytes, *, mode: int) -> None:
    """Create or replace a file with exact bytes and an exact mode."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    try:
        view = memoryview(data)
        while view:
            written = os.write(descriptor, view)
            view = view[written:]
        os.fchmod(descriptor, mode)
    finally:
        os.close(descriptor)


def write_json(path: str | Path, value: Any, *, mode: int) -> None:
    write_file(path, (json.dumps(value, indent=2, sort_keys=True) + "\n").encode("utf-8"), mode=mode)


def make_read_only(root: str | Path) -> None:
    """Strip every write bit from a tree, bottom up, so the operator cannot edit it casually."""
    base = Path(root)
    for dirpath, dirnames, filenames in os.walk(base, topdown=False):
        for name in filenames:
            path = Path(dirpath) / name
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise HarnessError("symlink in a release tree")
            os.chmod(path, 0o555 if info.st_mode & stat.S_IXUSR else 0o444)
        for name in dirnames:
            path = Path(dirpath) / name
            if stat.S_ISLNK(path.lstat().st_mode):
                raise HarnessError("symlink in a release tree")
            os.chmod(path, 0o555)
    os.chmod(base, 0o555)


def writable_entries(root: str | Path) -> list[str]:
    """Every path in the tree that still carries a write bit, as relative names."""
    base = Path(root)
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(base):
        for name in dirnames + filenames:
            path = Path(dirpath) / name
            info = path.lstat()
            if info.st_mode & (stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH):
                found.append(path.relative_to(base).as_posix())
    if Path(base).lstat().st_mode & (stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH):
        found.append(".")
    return sorted(found)


def ensure_private_dir(path: str | Path) -> Path:
    target = Path(path)
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(target, 0o700)
    return target


def destroy_private_dir(path: str | Path) -> None:
    """Remove a staging tree this process created. Nothing outside it is touched."""
    base = Path(path)
    for dirpath, _dirnames, _filenames in os.walk(base):
        try:
            os.chmod(dirpath, 0o700)
        except OSError:
            pass
    shutil.rmtree(base, ignore_errors=True)
