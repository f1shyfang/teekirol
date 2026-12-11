"""Focused tests for the private attempt journal and its lock.

Two layers are covered.

The first layer drives :mod:`teekirol_conversations.journal` directly in this
process: the exact bytes it writes, the bound and the private mode it insists on,
the closed schema it accepts, and the visibility each publication failure leaves
behind. Filesystem failures are injected by rebinding the one ``os`` entry point
under test, so no production test hook exists.

The second layer runs the *installed* console executable through a test-only
launcher in an isolated child process. The launcher rebinds the same ``os`` and
``json`` entry points in that child, records a bounded ordering log (event slugs,
ordinals, basenames and lock state only) and injects one synthetic failure or one
synthetic abrupt exit at a named point: immediately before the initial link,
immediately before a replacement, during the parent-directory flush after each
successful publication, when the published temporary file is removed, and — for the
abrupt exits — straight after a successful link or replace and before that flush is
confirmed. Validation and flush completion are logged only after the installed
parser and the real ``fsync`` returned, so their order relative to the first request
is observable while that request is still open.

Every fault case asserts absence or the previous entry before publication, the
complete visible entry after publication, that the attempt-directory lock was held,
zero subsequent HTTP and an empty destructive-event set; an unlink of the published
target is recorded *before* the syscall, so a failed rollback can never look like no
attempt. Each post-publication failure is then re-resumed: once with the under-lock
flush failing again (exit 1, valid entry, zero HTTP, no flush completion) and once
with it allowed, where the first request must be the exact stored identifier action.

A process that exits, by signal or by a synthetic abrupt exit, is also distinguished
from kernel or power-loss durability: the local fixture filesystem keeps the fsynced
entry, so a restart reads a complete record with the exact stored next action. The
documented crash-consistent set (absent or complete for initial creation, complete
old or new for replacement) is what a real crash may leave; these tests observe the
complete case on this local filesystem and never claim more.
"""

from __future__ import annotations

import json
import os
import pathlib
import signal
import stat
import sys
import time
import uuid

import pytest

from cli_support import (
    CHALLENGE,
    CONVERSATION,
    CONVERSATION_PATH,
    MESSAGE_TEXT,
    MESSAGES_PATH,
    ORIGIN,
    START_PATH,
    VERIFICATION_PATH,
    ConsoleProcess,
    LoopbackFixture,
    answerable_state,
    assert_content_free,
    attempt_directory,
    console_executable,
    create_start_body,
    directory_for,
    directory_lock_state,
    echo_receipt,
    empty_page,
    event_names,
    fifo_path,
    install_launcher,
    journal_mode,
    journal_record,
    launcher_events,
    read_journal,
    receipt_body,
    retry_message_path,
    retry_proof_path,
    run_console,
    run_launcher,
    scripts_directory,
    spawn_launcher,
    wait_for_event,
    verified_state,
    write_journal,
)
from teekirol_conversations import journal

START_KEY = "5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47"


@pytest.fixture()
def attempt(tmp_path: pathlib.Path) -> pathlib.Path:
    return tmp_path / "attempt.json"


# -------------------------------------------------------------------- the record


def test_serialized_record_has_the_closed_layout() -> None:
    record = journal.JournalRecord(
        origin=ORIGIN, phase="read", k=START_KEY, c=CONVERSATION, m=str(uuid.uuid4())
    )
    payload = journal.serialize(record)
    assert payload.endswith(b"\n")
    assert json.loads(payload) == {
        "origin": ORIGIN,
        "phase": "read",
        "k": START_KEY,
        "c": CONVERSATION,
        "m": record.m,
    }
    lines = payload.decode("utf-8").splitlines()
    assert [line.strip().split(":")[0].strip('"') for line in lines[1:-1]] == [
        "origin",
        "phase",
        "k",
        "c",
        "m",
    ]
    assert_content_free(payload.decode("utf-8"), "the serialized record")


def test_the_largest_possible_record_fits_the_bound() -> None:
    record = journal.JournalRecord(
        origin="https://partner.synthetic.example:8443",
        phase="proof",
        k=str(uuid.uuid4()),
        c=str(uuid.uuid4()),
        m=str(uuid.uuid4()),
        h=str(uuid.uuid4()),
        s=str(uuid.uuid4()),
    )
    payload = journal.serialize(record)
    assert len(payload) <= journal.JOURNAL_MAX_BYTES
    assert journal.parse(payload, record.origin) == record


def test_the_record_representation_hides_the_origin() -> None:
    record = journal.JournalRecord(
        origin="https://partner.synthetic.example:8443", phase="start", k=START_KEY
    )
    text = repr(record)
    assert "partner.synthetic.example" not in text
    assert START_KEY in text


def test_transition_omits_unknown_identifiers() -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    retired = record.transition(phase="read", c=CONVERSATION)
    assert retired.c == CONVERSATION
    assert retired.m is None
    assert set(json.loads(journal.serialize(retired))) == {"origin", "phase", "k", "c"}


# ------------------------------------------------------------- the attempt lock


def test_create_publishes_a_private_journal_that_reads_back(attempt: pathlib.Path) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=str(uuid.uuid4()))
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        attempt_journal.create(record)
        assert journal_mode(attempt) == 0o600
        assert [entry.name for entry in attempt.parent.iterdir()] == [attempt.name]
        assert attempt_journal.read(ORIGIN) == record


def test_creation_is_private_even_with_a_wide_umask(attempt: pathlib.Path) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=str(uuid.uuid4()))
    previous = os.umask(0o777)
    try:
        with journal.AttemptJournal.acquire(attempt) as attempt_journal:
            attempt_journal.create(record)
    finally:
        os.umask(previous)
    assert journal_mode(attempt) == 0o600


def test_creation_never_overwrites_an_existing_journal(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record())
    before = attempt.read_bytes()
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=str(uuid.uuid4()))
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.create(record)
    assert "--resume" in refused.value.reason
    assert attempt.read_bytes() == before


def test_publication_replaces_the_record_and_keeps_the_mode(attempt: pathlib.Path) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        attempt_journal.create(record)
        updated = record.transition(phase="read", c=CONVERSATION)
        attempt_journal.publish(updated)
        assert journal_mode(attempt) == 0o600
        assert attempt_journal.read(ORIGIN) == updated
    assert [entry.name for entry in attempt.parent.iterdir()] == [attempt.name]


def test_a_second_writer_fails_before_any_journal_access(attempt: pathlib.Path) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    with journal.AttemptJournal.acquire(attempt) as first:
        first.create(record)
        with pytest.raises(journal.JournalError) as refused:
            journal.AttemptJournal.acquire(attempt)
        assert "lock" in refused.value.reason
    with journal.AttemptJournal.acquire(attempt) as second:
        assert second.read(ORIGIN) == record


def test_a_symlinked_attempt_directory_is_refused(tmp_path: pathlib.Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    with pytest.raises(journal.JournalError):
        journal.AttemptJournal.acquire(link / "attempt.json")


def test_a_missing_attempt_directory_is_refused(tmp_path: pathlib.Path) -> None:
    with pytest.raises(journal.JournalError):
        journal.AttemptJournal.acquire(tmp_path / "absent" / "attempt.json")


# --------------------------------------------------- the private attempt directory


def test_a_wide_attempt_directory_is_refused_before_any_journal_access(
    tmp_path: pathlib.Path,
) -> None:
    directory = attempt_directory()
    directory.chmod(0o750)
    journal_path = write_journal(directory / "attempt.json", journal_record())
    with pytest.raises(journal.JournalError) as refused:
        journal.AttemptJournal.acquire(journal_path)
    assert "0700" in refused.value.reason
    assert journal_path.exists()
    directory.chmod(0o700)


def test_a_wide_attempt_directory_is_never_locked(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = attempt_directory()
    directory.chmod(0o755)
    locks: list[int] = []
    monkeypatch.setattr(
        journal.fcntl, "flock", lambda descriptor, operation: locks.append(descriptor)
    )
    with pytest.raises(journal.JournalError):
        journal.AttemptJournal.acquire(directory / "attempt.json")
    assert locks == []
    directory.chmod(0o700)


def test_an_attempt_directory_owned_by_another_user_is_refused(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    attempt.parent.chmod(0o700)
    monkeypatch.setattr(os, "geteuid", lambda: os.getuid() + 1)
    with pytest.raises(journal.JournalError) as refused:
        journal.AttemptJournal.acquire(attempt)
    assert "owned" in refused.value.reason


def test_a_journal_owned_by_another_user_is_refused(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_journal(attempt, journal_record())
    monkeypatch.setattr(os, "geteuid", lambda: os.getuid() + 1)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "owned" in refused.value.reason


def test_the_installed_console_refuses_a_wide_attempt_directory(
    tmp_path: pathlib.Path,
) -> None:
    directory = attempt_directory()
    directory.chmod(0o755)
    journal_path = write_journal(directory / "attempt.json", journal_record())
    with LoopbackFixture({}) as fixture:
        ran = run_console(
            "--resume", str(journal_path), origin=fixture.origin, timeout=30.0
        )
        assert fixture.requests == []
    directory.chmod(0o700)
    assert ran.returncode == 1
    assert "0700" in ran.stderr
    assert_content_free(ran.stdout + ran.stderr, "the console output")


# ------------------------------------------------------------ what resume accepts


def _collect(attempt: pathlib.Path) -> journal.JournalRecord:
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        return attempt_journal.read(ORIGIN)


def test_resume_refuses_a_missing_entry(attempt: pathlib.Path) -> None:
    attempt.parent.mkdir(parents=True, exist_ok=True)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "--resume" in refused.value.reason


def test_resume_refuses_a_symlinked_entry(attempt: pathlib.Path) -> None:
    elsewhere = attempt.parent / "elsewhere.json"
    write_journal(elsewhere, journal_record())
    attempt.symlink_to(elsewhere)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "regular file" in refused.value.reason


def test_resume_refuses_a_directory_entry(attempt: pathlib.Path) -> None:
    attempt.mkdir()
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "regular file" in refused.value.reason


def test_resume_refuses_a_fifo_without_waiting_on_it(attempt: pathlib.Path) -> None:
    fifo_path(attempt.parent)
    started = time.monotonic()
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    elapsed = time.monotonic() - started
    assert "regular file" in refused.value.reason
    assert elapsed < 5.0, "a FIFO target must never be waited on"


def test_the_installed_console_refuses_a_fifo_target(tmp_path: pathlib.Path) -> None:
    directory = attempt_directory()
    journal_path = fifo_path(directory)
    with LoopbackFixture({}) as fixture:
        ran = run_console(
            "--resume", str(journal_path), origin=fixture.origin, timeout=30.0
        )
        assert fixture.requests == []
    assert ran.returncode == 1
    assert "regular file" in ran.stderr


@pytest.mark.parametrize("mode", [0o644, 0o640, 0o400, 0o700])
def test_resume_refuses_a_journal_that_is_not_exactly_0600(
    attempt: pathlib.Path, mode: int
) -> None:
    write_journal(attempt, journal_record(), mode)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "0600" in refused.value.reason
    assert journal_mode(attempt) == mode


def test_resume_refuses_an_oversized_journal(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record())
    with attempt.open("ab") as handle:
        handle.write(b" " * journal.JOURNAL_MAX_BYTES)
    attempt.chmod(0o600)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "larger" in refused.value.reason


def test_an_oversized_payload_is_refused_by_the_parser() -> None:
    with pytest.raises(journal.JournalError) as refused:
        journal.parse(b" " * (journal.JOURNAL_MAX_BYTES + 1), ORIGIN)
    assert "larger" in refused.value.reason


def test_an_unbounded_record_never_reaches_a_temporary_file(
    attempt: pathlib.Path,
) -> None:
    record = journal.JournalRecord(
        origin="https://" + "listing.example/" + "x" * journal.JOURNAL_MAX_BYTES,
        phase="start",
        k=START_KEY,
    )
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.create(record)
        with pytest.raises(journal.JournalError):
            attempt_journal.publish(record)
    assert "larger" in refused.value.reason
    assert list(attempt.parent.iterdir()) == []


def test_resume_reads_at_most_the_bound_through_one_descriptor(
    attempt: pathlib.Path,
) -> None:
    record = journal.JournalRecord(
        origin=ORIGIN, phase="proof", k=START_KEY, c=CONVERSATION, m=str(uuid.uuid4()),
        h=CHALLENGE, s=str(uuid.uuid4()),
    )
    payload = journal.serialize(record)
    # Exactly at the bound still parses.
    attempt.write_bytes(payload + b" " * (journal.JOURNAL_MAX_BYTES - len(payload)))
    attempt.chmod(0o600)
    assert _collect(attempt) == record


def test_resume_refuses_bytes_that_are_not_utf8(attempt: pathlib.Path) -> None:
    attempt.write_bytes(b'{"origin": "\xff\xfe"}')
    attempt.chmod(0o600)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "UTF-8" in refused.value.reason


def test_resume_refuses_a_repeated_field(attempt: pathlib.Path) -> None:
    payload = (
        '{"origin": "%s", "phase": "start", "k": "%s", "k": "%s"}'
        % (ORIGIN, START_KEY, START_KEY)
    )
    attempt.write_text(payload, encoding="utf-8")
    attempt.chmod(0o600)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "repeats a field" in refused.value.reason


@pytest.mark.parametrize(
    "raw",
    [
        "[]",
        "null",
        '"journal"',
        "42",
        '{"origin": "%s", "phase": "start", "k": "%s", "text": "x"}' % (ORIGIN, START_KEY),
        '{"origin": "%s", "phase": "start", "k": "%s", "c": null}' % (ORIGIN, START_KEY),
        '{"origin": "%s", "phase": "start", "k": null}' % ORIGIN,
        '{"origin": "%s", "phase": "start", "k": "%s", "version": 1}' % (ORIGIN, START_KEY),
        "not json at all",
    ],
)
def test_resume_refuses_a_closed_schema_violation(
    attempt: pathlib.Path, raw: str
) -> None:
    attempt.write_text(raw, encoding="utf-8")
    attempt.chmod(0o600)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert refused.value.reason
    assert (raw in refused.value.reason) is False


@pytest.mark.parametrize(
    ("phase", "identifiers"),
    [
        ("start", {"c": CONVERSATION}),
        ("send", {}),
        ("send", {"c": CONVERSATION, "m": str(uuid.uuid4()), "h": CHALLENGE}),
        ("read", {"c": CONVERSATION, "h": CHALLENGE}),
        ("proof", {"c": CONVERSATION, "m": str(uuid.uuid4()), "h": CHALLENGE}),
    ],
)
def test_resume_refuses_a_phase_with_the_wrong_identifiers(
    attempt: pathlib.Path, phase: str, identifiers: dict[str, str]
) -> None:
    record = journal_record(phase=phase, **identifiers)
    write_journal(attempt, record)
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert phase in refused.value.reason


@pytest.mark.parametrize(
    "value",
    [
        START_KEY.upper(),
        "5b8e1d42-7c3a-1f96-8d21-3e6f9a0b1c47",
        "5b8e1d42-7c3a-4f96-0d21-3e6f9a0b1c47",
        "5b8e1d427c3a4f968d213e6f9a0b1c47",
        "not-a-uuid",
    ],
)
def test_resume_refuses_a_noncanonical_identifier(
    attempt: pathlib.Path, value: str
) -> None:
    write_journal(attempt, journal_record(k=value))
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "UUIDv4" in refused.value.reason
    assert value not in refused.value.reason


def test_resume_refuses_a_foreign_origin(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record(origin="http://127.0.0.1:19999"))
    with pytest.raises(journal.JournalError) as refused:
        _collect(attempt)
    assert "origin" in refused.value.reason


def test_resume_flushes_the_parent_under_the_lock_before_returning(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_journal(attempt, journal_record())
    observed: list[tuple[bool, str]] = []
    real_fsync = os.fsync

    def recording_fsync(descriptor: int) -> None:
        details = os.fstat(descriptor)
        observed.append(
            (stat.S_ISDIR(details.st_mode), directory_lock_state(attempt))
        )
        real_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", recording_fsync)
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        attempt_journal.read(ORIGIN)
    assert observed == [(True, "held")]


def test_resume_does_not_flush_when_validation_fails(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_journal(attempt, journal_record(k="not-a-uuid"))
    flushes: list[int] = []
    monkeypatch.setattr(os, "fsync", lambda descriptor: flushes.append(descriptor))
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        with pytest.raises(journal.JournalError):
            attempt_journal.read(ORIGIN)
    assert flushes == []


# ------------------------------------------------- in-process publication failures


def test_initial_link_failure_leaves_no_entry(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)

    def failing_link(*args: object, **kwargs: object) -> None:
        raise OSError(5, "synthetic link failure")

    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        monkeypatch.setattr(os, "link", failing_link)
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.create(record)
    assert "published" in refused.value.reason
    assert not attempt.exists()
    assert list(attempt.parent.iterdir()) == []


def test_initial_directory_flush_failure_keeps_the_complete_entry(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    real_fsync = os.fsync

    def failing_directory_flush(descriptor: int) -> None:
        if stat.S_ISDIR(os.fstat(descriptor).st_mode):
            raise OSError(5, "synthetic directory flush failure")
        real_fsync(descriptor)

    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        monkeypatch.setattr(os, "fsync", failing_directory_flush)
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.create(record)
    assert "flushed" in refused.value.reason
    assert journal_mode(attempt) == 0o600
    assert read_journal(attempt)["k"] == START_KEY


def test_replacement_failure_keeps_the_previous_entry(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        attempt_journal.create(record)
        before = attempt.read_bytes()

        def failing_replace(*args: object, **kwargs: object) -> None:
            raise OSError(5, "synthetic replace failure")

        monkeypatch.setattr(os, "replace", failing_replace)
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.publish(record.transition(phase="read", c=CONVERSATION))
        assert "replaced" in refused.value.reason
        assert attempt.read_bytes() == before
        assert [entry.name for entry in attempt.parent.iterdir()] == [attempt.name]


def test_replacement_directory_flush_failure_keeps_the_new_entry(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    real_fsync = os.fsync
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        attempt_journal.create(record)

        def failing_directory_flush(descriptor: int) -> None:
            if stat.S_ISDIR(os.fstat(descriptor).st_mode):
                raise OSError(5, "synthetic directory flush failure")
            real_fsync(descriptor)

        monkeypatch.setattr(os, "fsync", failing_directory_flush)
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.publish(record.transition(phase="read", c=CONVERSATION))
    assert "flushed" in refused.value.reason
    assert read_journal(attempt) == {
        "origin": ORIGIN,
        "phase": "read",
        "k": START_KEY,
        "c": CONVERSATION,
    }


def test_an_existing_temporary_name_is_never_removed(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An exclusive-open collision must not delete the file that already exists."""
    monkeypatch.setattr(journal.secrets, "token_hex", lambda size: "0" * (size * 2))
    existing = attempt.parent / f".{attempt.name}.{'0' * 16}.tmp"
    existing.write_bytes(b"not this invocation's file\n")
    existing.chmod(0o600)
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.create(record)
    assert "created" in refused.value.reason
    assert existing.read_bytes() == b"not this invocation's file\n"
    assert not attempt.exists()


def test_a_temporary_unlink_failure_after_publication_keeps_the_complete_entry(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    record = journal.JournalRecord(origin=ORIGIN, phase="start", k=START_KEY)
    real_unlink = os.unlink

    def failing_temporary_unlink(name: object, **kwargs: object) -> None:
        if str(name).startswith(f".{attempt.name}."):
            raise OSError(5, "synthetic temporary unlink failure")
        real_unlink(name, **kwargs)  # type: ignore[arg-type]

    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        monkeypatch.setattr(os, "unlink", failing_temporary_unlink)
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.create(record)
    assert "temporary file could not be removed" in refused.value.reason
    assert journal_mode(attempt) == 0o600
    assert read_journal(attempt)["k"] == START_KEY
    monkeypatch.undo()
    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        assert attempt_journal.read(ORIGIN) == record


def test_resume_flush_failure_raises_and_leaves_the_entry(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_journal(attempt, journal_record())
    before = attempt.read_bytes()

    def failing_directory_flush(descriptor: int) -> None:
        raise OSError(5, "synthetic directory flush failure")

    with journal.AttemptJournal.acquire(attempt) as attempt_journal:
        monkeypatch.setattr(os, "fsync", failing_directory_flush)
        with pytest.raises(journal.JournalError) as refused:
            attempt_journal.read(ORIGIN)
    assert "flushed" in refused.value.reason
    assert attempt.read_bytes() == before


# ------------------------------------------- installed console fault-injection runs


def _harness(directory: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
    journal_path = directory / "attempt.json"
    log_path = directory / "fault.log"
    launcher = install_launcher(directory)
    return journal_path, log_path, launcher


def _no_rollback(events: list[dict[str, object]]) -> bool:
    """True when no event touched the published target destructively."""
    return not any(
        entry["event"] == "unlink" and entry.get("target") is not None
        for entry in events
    )


def test_installed_console_stops_before_the_initial_link(
    tmp_path: pathlib.Path,
) -> None:
    directory = directory_for()
    journal_path, log_path, launcher = _harness(directory)
    with LoopbackFixture({}) as fixture:
        ran = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="before-link",
        )
        assert fixture.requests == []
    assert ran.returncode == 1
    assert "published" in ran.stderr
    assert not journal_path.exists()
    events = launcher_events(log_path)
    faults = [entry for entry in events if entry["event"] == "fault"]
    assert [entry["at"] for entry in faults] == ["before-link"]
    assert faults[0]["lock"] == "held"
    assert "link" not in event_names(events)
    assert _no_rollback(events)
    assert_content_free(ran.stdout + ran.stderr, "the console output")


def test_installed_console_stops_before_replacement_and_keeps_the_previous_phase(
    tmp_path: pathlib.Path,
) -> None:
    directory = directory_for()
    journal_path, log_path, launcher = _harness(directory)
    script = {("POST", START_PATH): [("json", 201, create_start_body())]}
    with LoopbackFixture(script) as fixture:
        ran = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="before-replace",
            input_text=f"{MESSAGE_TEXT}\n",
        )
        assert fixture.keys() == [f"POST {START_PATH}"]
        assert fixture.requests[0]["idempotency_key"] is not None
    assert ran.returncode == 1
    assert "replaced" in ran.stderr
    saved = read_journal(journal_path)
    assert saved["phase"] == "start"
    assert saved["origin"] == fixture.origin
    assert set(saved) == {"origin", "phase", "k"}
    events = launcher_events(log_path)
    faults = [entry for entry in events if entry["event"] == "fault"]
    assert [entry["at"] for entry in faults] == ["before-replace"]
    assert faults[0]["lock"] == "held"
    assert "replace" not in event_names(events)
    assert _no_rollback(events)


def test_post_link_flush_failure_publishes_the_initial_journal_and_re_resumes(
    tmp_path: pathlib.Path,
) -> None:
    directory = directory_for()
    journal_path, log_path, launcher = _harness(directory)
    script = {
        ("POST", START_PATH): [("json", 201, create_start_body())],
        ("POST", MESSAGES_PATH): [echo_receipt],
        ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
        ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
    }
    with LoopbackFixture(script) as fixture:
        failed = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="post-link-dir-sync",
        )
        assert fixture.requests == []
        assert failed.returncode == 1
        assert "flushed" in failed.stderr
        published = read_journal(journal_path)
        assert published["phase"] == "start"
        assert set(published) == {"origin", "phase", "k"}
        start_key = published["k"]

        events = launcher_events(log_path)
        names = event_names(events)
        assert names.index("link") < names.index("dir-sync") < names.index("fault")
        fault = next(entry for entry in events if entry["event"] == "fault")
        assert fault["at"] == "post-link-dir-sync"
        assert fault["lock"] == "held"
        assert _no_rollback(events)

        # Re-resume: the under-lock flush fails again, with zero HTTP and no rollback.
        interrupted = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="dir-sync",
        )
        assert fixture.requests == []
        assert interrupted.returncode == 1
        assert "flushed" in interrupted.stderr
        assert read_journal(journal_path) == published
        recovery_events = launcher_events(log_path)[len(events) :]
        recovery_names = event_names(recovery_events)
        # Validation completed, then the flush itself failed: no HTTP, no flush
        # completion and nothing destructive.
        assert recovery_names[:4] == ["start", "open", "validate", "dir-sync"]
        assert recovery_names.index("dir-sync") < recovery_names.index("fault")
        assert "dir-sync-complete" not in recovery_names
        assert "link" not in recovery_names and "replace" not in recovery_names
        for entry in recovery_events:
            if entry["event"] in {"open", "validate", "dir-sync", "fault"}:
                assert entry["lock"] == "held"
        assert _no_rollback(recovery_events)

        # A fresh process with the flush allowed recovers under the identical key.
        resumed = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            input_text=f"{MESSAGE_TEXT}\n",
        )
        assert resumed.returncode == 0, resumed.stderr
        first = fixture.requests[0]
        assert f"{first['method']} {first['path']}" == f"POST {START_PATH}"
        assert first["idempotency_key"] == start_key
        assert fixture.count("POST", START_PATH) == 1
        assert fixture.count("POST", MESSAGES_PATH) == 1
        assert fixture.requests[1]["text_units"] is not None
        assert_content_free(
            journal_path.read_text(encoding="utf-8"), "the journal"
        )


def test_installed_console_stops_when_the_published_temporary_cannot_be_removed(
    tmp_path: pathlib.Path,
) -> None:
    """A post-publication cleanup failure stops with the complete entry and no HTTP."""
    directory = attempt_directory()
    journal_path, log_path, launcher = _harness(directory)
    with LoopbackFixture({}) as fixture:
        ran = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="temp-unlink",
        )
        assert fixture.requests == []
        assert ran.returncode == 1
        assert "temporary file could not be removed" in ran.stderr
        published = read_journal(journal_path)
        assert published["phase"] == "start"
        assert set(published) == {"origin", "phase", "k"}
        assert journal_mode(journal_path) == 0o600
        events = launcher_events(log_path)
        names = event_names(events)
        assert names.index("link") < names.index("temp-unlink") < names.index("fault")
        fault = next(entry for entry in events if entry["event"] == "fault")
        assert fault["at"] == "temp-unlink"
        assert fault["lock"] == "held"
        assert _no_rollback(events)

        # The published entry is complete and immediately resumable, same key.
        fixture.rescript(
            {
                ("POST", START_PATH): [("json", 201, create_start_body())],
                ("POST", MESSAGES_PATH): [echo_receipt],
                ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
                ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
            }
        )
        resumed = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            input_text=f"{MESSAGE_TEXT}\n",
        )
        assert resumed.returncode == 0, resumed.stderr
        assert fixture.requests[0]["idempotency_key"] == published["k"]


def test_a_resume_validates_and_flushes_under_the_lock_before_the_first_request(
    tmp_path: pathlib.Path,
) -> None:
    """The ordering is observed while the very first request is still open."""
    directory = attempt_directory()
    log_path = directory / "fault.log"
    launcher = install_launcher(directory)
    with LoopbackFixture({("POST", START_PATH): [("hang",)]}) as fixture:
        journal_path = write_journal(
            directory / "attempt.json", journal_record(origin=fixture.origin)
        )
        child = spawn_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
        )
        try:
            fixture.wait_for(1)
            wait_for_event(log_path, "dir-sync-complete")
            events = launcher_events(log_path)
        finally:
            child.kill()
            child.wait(timeout=30.0)
            for stream in (child.stdout, child.stderr):
                if stream is not None:
                    stream.close()
    names = event_names(events)
    assert names[:4] == ["start", "open", "validate", "dir-sync"]
    assert names.index("validate") < names.index("dir-sync-complete")
    for entry in events:
        if entry["event"] in {"open", "validate", "dir-sync", "dir-sync-complete"}:
            assert entry["lock"] == "held"
    # Nothing was published by this invocation, so no destructive event happened.
    assert "link" not in names and "replace" not in names
    assert _no_rollback(events)


def test_abrupt_exit_after_an_initial_link_leaves_a_complete_record(
    tmp_path: pathlib.Path,
) -> None:
    """A process that exits before the directory flush is not power loss.

    The fsynced entry survives the exit, so the restart reads the complete record
    and repeats the identical stored start key.
    """
    directory = attempt_directory()
    journal_path, log_path, launcher = _harness(directory)
    with LoopbackFixture({("POST", START_PATH): [("hang",)]}) as fixture:
        ran = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="abrupt-after-link",
        )
        assert ran.returncode == 9
        assert fixture.requests == []
        published = read_journal(journal_path)
        assert published["phase"] == "start"
        assert set(published) == {"origin", "phase", "k"}
        assert journal_mode(journal_path) == 0o600
        events = launcher_events(log_path)
        names = event_names(events)
        assert "dir-sync" not in names and "dir-sync-complete" not in names
        assert next(entry for entry in events if entry["event"] == "abrupt")["at"] == (
            "abrupt-after-link"
        )
        assert _no_rollback(events)

        fixture.rescript(
            {
                ("POST", START_PATH): [("json", 201, create_start_body())],
                ("POST", MESSAGES_PATH): [echo_receipt],
                ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
                ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
            }
        )
        resumed = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            input_text=f"{MESSAGE_TEXT}\n",
        )
        assert resumed.returncode == 0, resumed.stderr
        assert fixture.requests[0]["idempotency_key"] == published["k"]


def test_abrupt_exit_after_a_replace_leaves_the_complete_new_record(
    tmp_path: pathlib.Path,
) -> None:
    """An exit after the replacement leaves the complete new phase, not a fragment."""
    directory = attempt_directory()
    journal_path = directory / "attempt.json"
    log_path = directory / "fault.log"
    launcher = install_launcher(directory)
    known: dict[str, str] = {}

    def retry_receipt(record: dict[str, object]) -> tuple[object, ...]:
        return ("json", 202, receipt_body(known["m"]))

    script = {
        ("POST", START_PATH): [("json", 201, create_start_body())],
        ("POST", MESSAGES_PATH): [echo_receipt],
        ("POST", MESSAGES_PATH + "/*/retry"): [retry_receipt],
        ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
        ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
    }
    with LoopbackFixture(script) as fixture:
        ran = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="abrupt-after-replace",
            ordinal=2,
            input_text=f"{MESSAGE_TEXT}\n",
        )
        assert ran.returncode == 9
        assert fixture.keys() == [f"POST {START_PATH}"]
        saved = read_journal(journal_path)
        assert saved["phase"] == "send"
        assert set(saved) == {"origin", "phase", "k", "c", "m"}
        known["m"] = saved["m"]
        assert journal_mode(journal_path) == 0o600
        events = launcher_events(log_path)
        names = event_names(events)
        assert next(entry for entry in events if entry["event"] == "abrupt")["at"] == (
            "abrupt-after-replace"
        )
        after_replace = names[len(names) - 1 - names[::-1].index("replace") :]
        assert after_replace == ["replace", "abrupt"]
        assert _no_rollback(events)

        resumed = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
        )
        assert resumed.returncode == 0, resumed.stderr
        retry = fixture.requests[1]
        assert f"{retry['method']} {retry['path']}" == (
            f"POST {retry_message_path(saved['m'])}"
        )
        assert retry["has_body"] is False
        assert fixture.count("POST", MESSAGES_PATH) == 0


def test_post_replace_flush_failure_publishes_the_send_phase_and_re_resumes(
    tmp_path: pathlib.Path,
) -> None:
    directory = directory_for()
    journal_path = directory / "attempt.json"
    log_path = directory / "fault.log"
    launcher = install_launcher(directory)
    known: dict[str, str] = {}

    def retry_receipt(record: dict[str, object]) -> tuple[object, ...]:
        return ("json", 202, receipt_body(known["m"]))

    script = {
        ("POST", START_PATH): [("json", 201, create_start_body())],
        ("POST", MESSAGES_PATH): [echo_receipt],
        ("POST", MESSAGES_PATH + "/*/retry"): [retry_receipt],
        ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
        ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
    }
    with LoopbackFixture(script) as fixture:
        failed = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="post-replace-dir-sync",
            ordinal=2,
            input_text=f"{MESSAGE_TEXT}\n",
        )
        # The start was acknowledged, the read phase was saved, and the new send
        # phase is visible; the message itself was never dispatched.
        assert fixture.keys() == [f"POST {START_PATH}"]
        assert failed.returncode == 1
        assert "flushed" in failed.stderr
        saved = read_journal(journal_path)
        assert saved["phase"] == "send"
        assert set(saved) == {"origin", "phase", "k", "c", "m"}
        assert saved["c"] == CONVERSATION
        known["m"] = saved["m"]
        assert_content_free(journal_path.read_text(encoding="utf-8"), "the journal")
        events = launcher_events(log_path)
        assert [entry["at"] for entry in events if entry["event"] == "fault"] == [
            "post-replace-dir-sync"
        ]
        assert _no_rollback(events)

        # Re-resume with the under-lock flush failing: exit 1, zero HTTP, no rollback.
        before = journal_path.read_bytes()
        interrupted = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="dir-sync",
        )
        assert interrupted.returncode == 1
        assert "flushed" in interrupted.stderr
        assert journal_path.read_bytes() == before
        assert fixture.keys() == [f"POST {START_PATH}"]

        # A fresh process with the flush allowed recovers by the exact bodyless retry.
        resumed = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
        )
        assert resumed.returncode == 0, resumed.stderr
        retry = fixture.requests[1]
        expected = f"POST {retry_message_path(saved['m'])}"
        assert f"{retry['method']} {retry['path']}" == expected
        assert retry["has_body"] is False
        assert fixture.count("POST", MESSAGES_PATH) == 0
        assert read_journal(journal_path)["phase"] == "read"


def test_post_replace_flush_failure_publishes_the_proof_phase_and_re_resumes(
    tmp_path: pathlib.Path,
) -> None:
    directory = directory_for()
    journal_path = directory / "attempt.json"
    log_path = directory / "fault.log"
    launcher = install_launcher(directory)
    script = {
        ("POST", START_PATH): [("json", 201, create_start_body())],
        ("POST", MESSAGES_PATH): [echo_receipt],
        ("GET", CONVERSATION_PATH): [
            ("json", 200, answerable_state()),
            ("json", 200, verified_state()),
        ],
        ("POST", VERIFICATION_PATH + "/*/submissions/*/retry"): [
            ("json", 200, {"outcome": "verified"})
        ],
        ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
    }
    with LoopbackFixture(script) as fixture:
        failed = run_launcher(
            launcher,
            "--state",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="post-replace-dir-sync",
            ordinal=4,
            input_text=f"{MESSAGE_TEXT}\n",
        )
        # Start, message and the first state read happened; the code was never asked
        # for and no submission was attempted.
        assert fixture.keys() == [
            f"POST {START_PATH}",
            f"POST {MESSAGES_PATH}",
            f"GET {CONVERSATION_PATH}",
        ]
        assert failed.returncode == 1
        saved = read_journal(journal_path)
        assert saved["phase"] == "proof"
        assert set(saved) == {"origin", "phase", "k", "c", "m", "h", "s"}
        assert saved["h"] == CHALLENGE
        assert uuid.UUID(saved["s"]).version == 4
        assert saved["s"] == saved["s"].lower()
        assert_content_free(journal_path.read_text(encoding="utf-8"), "the journal")

        before = journal_path.read_bytes()
        interrupted = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
            fault="dir-sync",
        )
        assert interrupted.returncode == 1
        assert journal_path.read_bytes() == before
        assert len(fixture.requests) == 3

        resumed = run_launcher(
            launcher,
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=log_path,
        )
        assert resumed.returncode == 0, resumed.stderr
        retry = fixture.requests[3]
        assert f"{retry['method']} {retry['path']}" == (
            f"POST {retry_proof_path(saved['h'], saved['s'])}"
        )
        assert retry["has_body"] is False
        assert fixture.count("POST", VERIFICATION_PATH) == 0
        assert read_journal(journal_path)["phase"] == "read"


def test_a_killed_process_keeps_the_published_journal_for_a_restart(
    tmp_path: pathlib.Path,
) -> None:
    """A process exit is not power loss: the fsynced entry survives a SIGKILL."""
    directory = directory_for()
    journal_path = directory / "attempt.json"
    script = {("POST", START_PATH): [("hang",)]}
    with LoopbackFixture(script) as fixture:
        console = ConsoleProcess("--state", str(journal_path), origin=fixture.origin)
        try:
            fixture.wait_for(1)
            console.process.send_signal(signal.SIGKILL)
            code = console.wait()
        finally:
            console.close()
        assert code < 0
        published = read_journal(journal_path)
        assert published["phase"] == "start"
        assert set(published) == {"origin", "phase", "k"}
        assert journal_mode(journal_path) == 0o600
        start_key = published["k"]

        fixture.rescript(
            {
                ("POST", START_PATH): [("json", 201, create_start_body())],
                ("POST", MESSAGES_PATH): [echo_receipt],
                ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
                ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
            }
        )
        resumed = run_launcher(
            install_launcher(directory),
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            journal_path=journal_path,
            log_path=directory / "restart.log",
            input_text=f"{MESSAGE_TEXT}\n",
        )
        assert resumed.returncode == 0, resumed.stderr
        assert fixture.requests[1]["idempotency_key"] == start_key
        assert read_journal(journal_path)["phase"] == "read"


def test_the_installed_console_is_resolved_beside_this_python() -> None:
    executable = console_executable()
    assert executable.name == "teekirol-conversations-quickstart"
    assert executable.is_absolute()
    assert os.access(executable, os.X_OK)
    beside_python = {
        scripts_directory().resolve(),
        pathlib.Path(sys.executable).parent.resolve(),
    }
    assert executable.parent in beside_python
