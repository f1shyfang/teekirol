"""Private, crash-consistent attempt journal and attempt-directory lock.

The installed quickstart is the only writer of one small JSON file per attempt.
That file is the whole of its durable state: the canonical origin, the phase that
names the next step, and the opaque contract identifiers the step needs. It never
holds message text, a proof code, the bearer token, the subject, a receipt body, a
cursor or provider metadata.

Everything in this module is strict by construction:

* One nonblocking advisory exclusive lock is taken on an open descriptor of the
  private attempt directory before the journal is read or created and is held
  until the last file and directory flush. A second writer fails before any HTTP.
  The descriptor itself must describe a directory that the effective user owns
  and that carries no group or other permission bit, so the journal is never
  reached through a directory another account can write to.
* The journal is opened with no-follow and nonblocking semantics through one
  descriptor relative to that locked directory, and its type, owner, mode and
  bytes are taken from the same descriptor, so no second path lookup can
  substitute a wider-mode or nonregular file between the check and the read. The
  read is bounded to the largest record this module can ever write, and a record
  the quickstart could not have written is refused before any temporary file is
  created.
* Only UTF-8 JSON with the exact seven known keys is accepted: duplicate keys,
  unknown keys, explicit nulls, non-canonical identifiers, an unrecognised phase,
  a phase carrying the wrong identifiers and a foreign origin are all refused.
* An initial record is published by linking a fully written and fsynced
  exclusive same-directory temporary file into place, so an existing journal is
  never overwritten. An updated record is published by writing a fresh temporary
  file, fsyncing and closing it, atomically replacing the target and then
  flushing the parent directory. A temporary name this invocation did not create
  is never removed, and any failure in the publication sequence stops the
  invocation.
* On any persistence failure the caller is told by a bounded
  :class:`JournalError`; this module never rolls the visible entry back and never
  substitutes an older record.

A caller that resumes must also establish durable installation: after validating
the visible entry it flushes the parent directory *under the same lock*, before
any HTTP. On that flush failure the visible entry is left exactly as it is.

The local filesystem is treated as a supported crash-consistent one. A process
that exits, including by an uncatchable signal, leaves the fsynced entry behind.
That is not a claim about kernel or power-loss durability, which only the flush
ordering above can address: after a crash between publication and a confirmed
directory flush the entry may be absent or complete (initial creation), or the
complete old or new record (replacement). A partial or inconsistent record is
never accepted on the next resume.
"""

from __future__ import annotations

import errno
import fcntl
import json
import os
import secrets
import stat
from dataclasses import dataclass, field, replace
from typing import Final, Literal, TypeAlias

from teekirol_conversations.validation import UUID_V4_PATTERN

#: Largest journal this module can ever write, and therefore the bound it accepts.
JOURNAL_MAX_BYTES: Final = 1_024

#: The four durable phases; each names the exact next step of an attempt.
PHASES: Final = ("start", "read", "send", "proof")

Phase: TypeAlias = Literal["start", "read", "send", "proof"]

#: The complete, closed set of journal keys. A field is absent, never null.
JOURNAL_KEYS: Final = ("origin", "phase", "k", "c", "m", "h", "s")

_IDENTIFIER_KEYS: Final = ("c", "m", "h", "s")

_JOURNAL_MODE: Final = 0o600

#: The attempt directory must be exactly this: owned by the effective user, with
#: no group or other bit, so only this account can add or replace the journal name.
_DIRECTORY_MODE: Final = 0o700

_READ_LIMIT: Final = JOURNAL_MAX_BYTES + 1

#: Which identifiers each phase requires and forbids. A phase with any other
#: combination is a record this quickstart could not have written.
PHASE_SHAPES: Final[dict[Phase, tuple[tuple[str, ...], tuple[str, ...]]]] = {
    "start": ((), _IDENTIFIER_KEYS),
    "send": (("c", "m"), ("h", "s")),
    "proof": (("c", "m", "h", "s"), ()),
    "read": (("c",), ("h", "s")),
}


class JournalError(Exception):
    """A bounded journal or lock failure.

    ``reason`` is one of this module's own fixed sentences. It never carries a
    path, a journal value, an identifier or an operating-system diagnostic, so it
    is safe to print.
    """

    __slots__ = ("reason",)

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason

    def __repr__(self) -> str:
        return f"JournalError({self.reason!r})"


@dataclass(frozen=True, slots=True)
class JournalRecord:
    """The complete durable record of one attempt.

    Only the canonical origin, the phase and the opaque identifiers appear here.
    An identifier that is not yet known is ``None`` and is therefore absent from
    the file. The origin stays out of the representation, so no diagnostic built
    from a record can name the configured partner endpoint.
    """

    origin: str = field(repr=False)
    phase: Phase
    k: str
    c: str | None = None
    m: str | None = None
    h: str | None = None
    s: str | None = None

    def transition(self, **changes: object) -> JournalRecord:
        """A copy of this record with the named fields replaced."""
        return replace(self, **changes)  # type: ignore[arg-type]


def serialize(record: JournalRecord) -> bytes:
    """Serialize one record exactly as it is written to disk.

    The key order is fixed, unknown identifiers are omitted and the trailing
    newline matches the format the quickstart has always written, so the two
    runtimes agree on the bytes of a single-writer attempt. A record larger than
    :data:`JOURNAL_MAX_BYTES` is refused here, before any temporary file exists.
    """
    _require_valid(record)
    ordered: dict[str, str] = {
        "origin": record.origin,
        "phase": record.phase,
        "k": record.k,
    }
    for field_name in _IDENTIFIER_KEYS:
        value = getattr(record, field_name)
        if value is not None:
            ordered[field_name] = value
    payload = (json.dumps(ordered, indent=2) + "\n").encode("utf-8")
    if len(payload) > JOURNAL_MAX_BYTES:
        raise JournalError("the journal record is larger than this module writes")
    return payload


class AttemptJournal:
    """The exclusive attempt-directory lock plus its one journal file.

    Use :meth:`acquire` to take the lock, :meth:`create` for new work,
    :meth:`read` to resume and :meth:`publish` for every later transition, then
    release the object (or leave the ``with`` block) when the invocation ends.
    The lock is held from acquisition until :meth:`close`.
    """

    __slots__ = ("_directory_fd", "_name", "_locked")

    def __init__(self, directory_fd: int, name: str) -> None:
        self._directory_fd = directory_fd
        self._name = name
        self._locked = True

    # ------------------------------------------------------------------ setup

    @classmethod
    def acquire(cls, path: str | os.PathLike[str]) -> AttemptJournal:
        """Take the attempt-directory lock for ``path`` without blocking.

        The directory itself is opened with directory and no-follow semantics, so
        a symlinked attempt directory is refused, and the descriptor it returns is
        then the only handle every journal operation uses. That descriptor must
        describe a directory owned by the effective user with no group or other
        permission bit; anything else is refused before the lock, before any
        journal access and before any HTTP. A second writer also fails here. The
        descriptor is closed on every setup failure.
        """
        absolute = os.path.abspath(os.fspath(path))
        directory, name = os.path.split(absolute)
        if not name or name in {".", ".."}:
            raise JournalError("the attempt path does not name a journal file")
        try:
            descriptor = os.open(
                directory,
                os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW,
            )
        except OSError:
            raise JournalError("the attempt directory cannot be opened") from None
        try:
            details = os.fstat(descriptor)
            if not stat.S_ISDIR(details.st_mode):
                raise JournalError("the attempt directory is not a directory")
            if details.st_uid != os.geteuid():
                raise JournalError(
                    "the attempt directory is not owned by the effective user"
                )
            if stat.S_IMODE(details.st_mode) & 0o077:
                raise JournalError(
                    "the attempt directory is not private (0700) and may be"
                    " replaced by another user"
                )
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                if error.errno in {errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK}:
                    raise JournalError(
                        "another process holds the attempt directory lock"
                    ) from None
                raise JournalError(
                    "the attempt directory lock cannot be taken"
                ) from None
        except BaseException:
            os.close(descriptor)
            raise
        return cls(descriptor, name)

    def close(self) -> None:
        """Release the lock and close the directory descriptor."""
        descriptor = self._directory_fd
        self._directory_fd = -1
        self._locked = False
        if descriptor >= 0:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(descriptor)
            except OSError:
                pass

    def __enter__(self) -> AttemptJournal:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    # -------------------------------------------------------------- publication

    def create(self, record: JournalRecord) -> None:
        """Publish a brand-new journal without ever overwriting an existing one.

        The payload is serialized — and therefore bounded — before a temporary
        file exists. A temporary name this invocation did not manage to create is
        never removed, the published entry is never rolled back, and every failure
        after the initial link stops the invocation with the complete visible
        entry in place.
        """
        payload = serialize(record)
        temporary = self._temporary_name()
        descriptor = self._open_temporary(temporary, "the journal could not be created")
        try:
            try:
                _write_all(descriptor, payload)
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        except OSError:
            self._discard_temporary(temporary)
            raise JournalError("the journal could not be created") from None
        try:
            os.link(
                temporary,
                self._name,
                src_dir_fd=self._directory_fd,
                dst_dir_fd=self._directory_fd,
            )
        except OSError as error:
            self._discard_temporary(temporary)
            if error.errno == errno.EEXIST:
                raise JournalError(
                    "the --state path already exists; use --resume"
                ) from None
            raise JournalError("the journal could not be published") from None
        self._remove_temporary(temporary)
        self._flush_directory()

    def publish(self, record: JournalRecord) -> None:
        """Atomically replace the journal and then flush the directory entry."""
        payload = serialize(record)
        temporary = self._temporary_name()
        descriptor = self._open_temporary(
            temporary, "the journal could not be replaced"
        )
        try:
            try:
                _write_all(descriptor, payload)
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        except OSError:
            self._discard_temporary(temporary)
            raise JournalError("the journal could not be replaced") from None
        try:
            os.replace(
                temporary,
                self._name,
                src_dir_fd=self._directory_fd,
                dst_dir_fd=self._directory_fd,
            )
        except OSError:
            self._discard_temporary(temporary)
            raise JournalError("the journal could not be replaced") from None
        self._flush_directory()

    # ------------------------------------------------------------------- resume

    def read(self, origin: str) -> JournalRecord:
        """Validate the visible journal, then flush its directory under the lock.

        The flush is what makes an already visible entry durable for this
        invocation. It happens after the complete entry has been validated and
        before the caller may dispatch anything, so a failed flush ends the
        invocation with no HTTP and with the visible entry left in place.

        The entry is opened once, with no-follow and nonblocking semantics, so a
        FIFO or a device is refused from descriptor metadata instead of being
        waited on, and its type, owner, mode and bytes all come from that one
        descriptor.
        """
        if not self._locked:
            raise JournalError("the attempt directory lock is not held")
        try:
            descriptor = os.open(
                self._name,
                os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK,
                dir_fd=self._directory_fd,
            )
        except OSError as error:
            if error.errno == errno.ELOOP:
                raise JournalError("the journal is not a regular file") from None
            raise JournalError(
                "the --resume path does not exist or cannot be opened"
            ) from None
        try:
            details = os.fstat(descriptor)
            if not stat.S_ISREG(details.st_mode):
                raise JournalError("the journal is not a regular file")
            if details.st_uid != os.geteuid():
                raise JournalError("the journal is not owned by the effective user")
            if stat.S_IMODE(details.st_mode) != _JOURNAL_MODE:
                raise JournalError("the journal mode is not private (0600)")
            payload = _read_bounded(descriptor)
        except OSError:
            raise JournalError("the journal could not be read") from None
        finally:
            os.close(descriptor)
        record = parse(payload, origin)
        self._flush_directory()
        return record

    # ------------------------------------------------------------------ private

    def _temporary_name(self) -> str:
        return f".{self._name}.{secrets.token_hex(8)}.tmp"

    def _open_temporary(self, name: str, failure: str) -> int:
        """Create exactly one private temporary file, or raise.

        A name that already exists is never removed: this invocation did not
        create it, so it is not this invocation's to delete.
        """
        try:
            descriptor = os.open(
                name,
                os.O_WRONLY
                | os.O_CREAT
                | os.O_EXCL
                | os.O_CLOEXEC
                | os.O_NOFOLLOW,
                _JOURNAL_MODE,
                dir_fd=self._directory_fd,
            )
        except OSError:
            raise JournalError(failure) from None
        try:
            os.fchmod(descriptor, _JOURNAL_MODE)
        except OSError:
            os.close(descriptor)
            self._discard_temporary(name)
            raise JournalError(failure) from None
        return descriptor

    def _remove_temporary(self, name: str) -> None:
        """Remove this invocation's temporary file after publication.

        A failure here leaves the complete published entry in place and stops the
        invocation, so the caller never continues on a half-cleaned directory.
        """
        try:
            os.unlink(name, dir_fd=self._directory_fd)
        except OSError:
            raise JournalError(
                "the journal was published but its temporary file could not be"
                " removed"
            ) from None

    def _discard_temporary(self, name: str) -> None:
        """Best-effort removal of this invocation's own unpublished temporary."""
        try:
            os.unlink(name, dir_fd=self._directory_fd)
        except OSError:
            pass

    def _flush_directory(self) -> None:
        if not self._locked:
            raise JournalError("the attempt directory lock is not held")
        try:
            os.fsync(self._directory_fd)
        except OSError:
            raise JournalError("the journal directory could not be flushed") from None


def parse(payload: bytes, origin: str) -> JournalRecord:
    """Validate one exact journal payload and return its record."""
    if len(payload) > JOURNAL_MAX_BYTES:
        raise JournalError("the journal is larger than the quickstart ever writes")
    try:
        text = payload.decode("utf-8")
    except UnicodeDecodeError:
        raise JournalError("the journal is not valid UTF-8") from None
    try:
        raw = json.loads(text, object_pairs_hook=_unique_object)
    except _DuplicateKey:
        raise JournalError("the journal repeats a field") from None
    except ValueError:
        raise JournalError("the journal is not valid JSON") from None
    if not isinstance(raw, dict):
        raise JournalError("the journal is not an object")
    for key in raw:
        if key not in JOURNAL_KEYS:
            raise JournalError(
                "the journal contains a field the quickstart never writes"
            )
    if raw.get("origin") != origin:
        raise JournalError("the journal origin does not match TEEKIROL_URL")
    phase = raw.get("phase")
    if not isinstance(phase, str) or phase not in PHASES:
        raise JournalError("the journal phase is not recognised")
    record = JournalRecord(
        origin=origin,
        phase=phase,  # type: ignore[arg-type]
        k=_identifier(raw.get("k")),
    )
    required, forbidden = PHASE_SHAPES[record.phase]
    for identifier in _IDENTIFIER_KEYS:
        value = _optional_identifier(raw, identifier)
        if identifier in required and value is None:
            raise JournalError(
                f"the journal phase {record.phase} requires {identifier}"
            )
        if identifier in forbidden and value is not None:
            raise JournalError(
                f"the journal phase {record.phase} must not carry {identifier}"
            )
        if value is not None:
            record = record.transition(**{identifier: value})
    _require_valid(record)
    return record


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    seen: set[str] = set()
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in seen:
            raise _DuplicateKey
        seen.add(key)
        result[key] = value
    return result


class _DuplicateKey(Exception):
    """Internal marker: the JSON document repeated an object member."""

    __slots__ = ()


def _identifier(value: object) -> str:
    if not isinstance(value, str) or UUID_V4_PATTERN.fullmatch(value) is None:
        raise JournalError("a journal identifier is not a canonical UUIDv4")
    return value


def _optional_identifier(raw: dict[str, object], field: str) -> str | None:
    if field not in raw:
        return None
    return _identifier(raw[field])


def _require_valid(record: JournalRecord) -> None:
    """Refuse to write a record the reader could not accept."""
    if record.phase not in PHASES:
        raise JournalError("the journal phase is not recognised")
    _identifier(record.k)
    required, forbidden = PHASE_SHAPES[record.phase]
    for identifier in _IDENTIFIER_KEYS:
        value = getattr(record, identifier)
        if value is not None:
            _identifier(value)
        if identifier in required and value is None:
            raise JournalError(
                f"the journal phase {record.phase} requires {identifier}"
            )
        if identifier in forbidden and value is not None:
            raise JournalError(
                f"the journal phase {record.phase} must not carry {identifier}"
            )


def _write_all(descriptor: int, payload: bytes) -> None:
    view = memoryview(payload)
    while view:
        written = os.write(descriptor, view)
        if written <= 0:
            raise OSError(errno.EIO, "short write")
        view = view[written:]


def _read_bounded(descriptor: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while total < _READ_LIMIT:
        chunk = os.read(descriptor, _READ_LIMIT - total)
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    if total > JOURNAL_MAX_BYTES:
        raise JournalError("the journal is larger than the quickstart ever writes")
    return b"".join(chunks)
