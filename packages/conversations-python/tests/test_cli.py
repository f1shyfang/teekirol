"""Focused tests for the resumable ``teekirol-conversations-quickstart``.

Two layers are covered.

The accelerated in-process layer calls :func:`teekirol_conversations.cli.run_cli`
with a scripted HTTPX transport, an ordinary protected pipe or a real
pseudo-terminal, and a short invocation budget. It asserts the exact request
sequence and bodies, the durable journal, the documented exit codes for every
entry in the closed error map, hidden input and restored terminal settings, and
that no message text, proof code, credential or subject ever reaches the journal,
standard output or standard error. A canary assertion is a boolean: a failing
assertion never prints the canary.

The installed layer runs the actual console executable beside this interpreter in
a fresh child process against a deterministic loopback fixture, over an ordinary
pipe and over a real pseudo-terminal. It covers the ordinary journey, a dropped
loopback answer, recovery with the identical stored identifiers, no replayed text
or proof, an interrupt at the hidden prompt, and one test under the real
60-second budget that is selected separately with ``-m real_deadline``.
"""

from __future__ import annotations

import asyncio
import errno
import fnmatch
import json
import os
import pathlib
import re
import sys
import threading
import time

import httpx
import pytest
import termios

import teekirol_conversations._terminal as terminal_module
import teekirol_conversations.cli as cli
from teekirol_conversations.validation import utf16_units
from cli_support import (
    CHALLENGE,
    CONVERSATION,
    CONVERSATION_PATH,
    ENVIRONMENT,
    MESSAGE,
    MESSAGE_TEXT,
    MESSAGES_PATH,
    ORIGIN,
    START_PATH,
    SUBJECT,
    TOKEN,
    VERIFY_CODE,
    VERIFICATION_PATH,
    Collector,
    ConsoleProcess,
    LoopbackFixture,
    PtyConsole,
    assert_content_free,
    answerable_state,
    console_executable,
    conversation_state,
    directory_lock_state,
    create_start_body,
    echo_enabled,
    echo_receipt,
    empty_page,
    install_terminal_launcher,
    installed_example,
    journal_mode,
    journal_record,
    page_body,
    pipe_lines,
    queued_input,
    read_journal,
    receipt_body,
    retry_message_path,
    retry_proof_path,
    run_console,
    scripts_directory,
    terminal_attributes,
    terminal_environment,
    terminal_events,
    terminal_pair,
    verified_state,
    write_journal,
)

UUID_V4 = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
STDOUT_LINE = re.compile(
    r"^(conversation [0-9a-f-]{36}|receipt [0-9a-f-]{36} accepted"
    r"|verification (verified|mismatched|locked|expired)"
    r"|messages \d+( more)?|handoff [a-z_]+|status [a-z-]+)$"
)

START_KEY = "5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47"


# ------------------------------------------------------------------- in-process rig


class ScriptedTransport:
    """A scripted HTTPX transport recording exactly what the client handed over."""

    def __init__(self, script: dict[tuple[str, str], list[object]]) -> None:
        self._script = {key: list(value) for key, value in script.items()}
        self.requests: list[dict[str, object]] = []
        self.unscripted: list[tuple[str, str]] = []
        self.transport = httpx.MockTransport(self._handle)

    @property
    def keys(self) -> list[str]:
        return [f"{entry['method']} {entry['path']}" for entry in self.requests]

    def count(self, method: str, path: str) -> int:
        return sum(
            1
            for entry in self.requests
            if entry["method"] == method and entry["path"] == path
        )

    async def _handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        decoded: object = None
        if request.content:
            try:
                decoded = json.loads(request.content)
            except ValueError:
                decoded = None
        entry: dict[str, object] = {
            "method": request.method,
            "path": path,
            "query": request.url.query.decode("ascii"),
            "has_body": bool(request.content),
            "idempotency_key": request.headers.get("idempotency-key"),
            "body": request.content,
            "client_message_id": (
                decoded.get("clientMessageId") if isinstance(decoded, dict) else None
            ),
        }
        self.requests.append(entry)
        key = (request.method, path)
        queue = self._script.get(key)
        if not queue:
            for (method, pattern), actions in self._script.items():
                if method != request.method:
                    continue
                if any(token in pattern for token in "*?[") and fnmatch.fnmatchcase(
                    path, pattern
                ):
                    queue = actions
                    break
        if not queue:
            self.unscripted.append(key)
            return httpx.Response(500, json={"unexpected": True})
        action = queue[0] if len(queue) == 1 else queue.pop(0)
        if callable(action):
            action = action(entry)
        return await self._answer(action)

    async def _answer(self, action: tuple[object, ...]) -> httpx.Response:
        kind = action[0]
        headers = {"x-request-id": "0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d"}
        if kind == "raise":
            raise httpx.ConnectError("synthetic loopback loss")
        if kind == "stall":
            await asyncio.sleep(float(action[1]))  # type: ignore[arg-type]
            return httpx.Response(201, json=create_start_body(), headers=headers)
        if kind == "error":
            return httpx.Response(
                int(action[1]),  # type: ignore[arg-type]
                json={
                    "error": {
                        "code": action[2],
                        "requestId": headers["x-request-id"],
                    }
                },
                headers={"content-type": "application/json", **headers},
            )
        extra = action[3] if len(action) > 3 else {}
        return httpx.Response(
            int(action[1]),  # type: ignore[arg-type]
            json=action[2],
            headers={
                "content-type": "application/json",
                **headers,
                **dict(extra),  # type: ignore[arg-type]
            },
        )


class Outcome:
    def __init__(
        self,
        exit_code: int,
        transport: ScriptedTransport,
        stdout: Collector,
        stderr: Collector,
        journal: pathlib.Path,
    ) -> None:
        self.exit_code = exit_code
        self.transport = transport
        self.calls = transport.requests
        self.keys = transport.keys
        self.stdout = stdout.text()
        self.stderr = stderr.text()
        self.journal = journal

    def saved(self) -> dict[str, str]:
        return read_journal(self.journal)

    def count(self, method: str, path: str) -> int:
        return sum(
            1
            for entry in self.calls
            if entry["method"] == method and entry["path"] == path
        )


def invoke(
    *argument_groups: str,
    journal: pathlib.Path,
    script: dict[tuple[str, str], list[object]] | None = None,
    lines: tuple[str, ...] = (),
    hold: bool = False,
    environment: dict[str, str] | None = None,
    deadline: float = 10.0,
    stdin_fd: int | None = None,
    stdout: Collector | None = None,
    stderr: Collector | None = None,
    transport: ScriptedTransport | None = None,
) -> Outcome:
    scripted = ScriptedTransport(script or {})
    out = Collector() if stdout is None else stdout
    err = Collector() if stderr is None else stderr
    close_after: list[int] = []
    created = stdin_fd is None
    if stdin_fd is None:
        stdin_fd, write_fd = pipe_lines(lines, hold=hold)
        if write_fd >= 0:
            close_after.append(write_fd)
    try:
        exit_code = cli.run_cli(
            argv=[*argument_groups, str(journal)],
            environ=ENVIRONMENT if environment is None else environment,
            stdin_fd=stdin_fd,
            stdout=out,
            stderr=err,
            _transport=(transport or scripted).transport,
            _deadline_seconds=deadline,
        )
    finally:
        for descriptor in close_after:
            os.close(descriptor)
        if created:
            try:
                os.close(stdin_fd)
            except OSError:
                pass
    return Outcome(exit_code, transport or scripted, out, err, journal)


def resume(
    journal: pathlib.Path,
    *,
    script: dict[tuple[str, str], list[object]],
    record: dict[str, str] | None = None,
    lines: tuple[str, ...] = (),
    hold: bool = False,
    deadline: float = 10.0,
    environment: dict[str, str] | None = None,
) -> Outcome:
    if record is not None:
        write_journal(journal, record)
    return invoke(
        "--resume",
        journal=journal,
        script=script,
        lines=lines,
        hold=hold,
        deadline=deadline,
        environment=environment,
    )


@pytest.fixture()
def attempt(tmp_path: pathlib.Path) -> pathlib.Path:
    return tmp_path / "attempt.json"


def path_receipt(record: dict[str, object]) -> tuple[object, ...]:
    """A receipt carrying the client message ID the request path names."""
    segments = str(record["path"]).split("/")
    return ("json", 202, receipt_body(segments[-2]))


FULL_SCRIPT: dict[tuple[str, str], list[object]] = {
    ("POST", START_PATH): [("json", 201, create_start_body())],
    ("POST", MESSAGES_PATH): [echo_receipt],
    ("POST", MESSAGES_PATH + "/*/retry"): [path_receipt],
    ("GET", CONVERSATION_PATH): [
        ("json", 200, answerable_state()),
        ("json", 200, verified_state()),
    ],
    ("POST", VERIFICATION_PATH): [("json", 200, {"outcome": "verified"})],
    ("POST", VERIFICATION_PATH + "/*/submissions/*/retry"): [
        ("json", 200, {"outcome": "verified"})
    ],
    ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
}


def script(
    overrides: dict[tuple[str, str], list[object]] | None = None,
) -> dict[tuple[str, str], list[object]]:
    merged = dict(FULL_SCRIPT)
    if overrides:
        merged.update(overrides)
    return merged


# ------------------------------------------------------- closed command line


def test_help_is_standalone_and_needs_no_streams_or_configuration() -> None:
    """Help is the only argument, and it never touches stdin or the environment."""
    for argument in ("--help", "-h"):
        out, err = Collector(), Collector()
        code = cli.run_cli(
            argv=[argument],
            environ={},
            stdout=out,
            stderr=err,
            _deadline_seconds=5.0,
        )
        assert code == 0
        assert err.text().startswith("usage:")
        assert out.text() == ""


@pytest.mark.parametrize(
    "arguments",
    [
        ("--help", "path"),
        ("-h", "--state", "path"),
        ("--state", "path", "--help"),
    ],
)
def test_help_never_combines_with_a_mode_or_a_trailing_argument(
    arguments: tuple[str, ...], attempt: pathlib.Path
) -> None:
    out, err = Collector(), Collector()
    code = cli.run_cli(
        argv=list(arguments),
        environ=ENVIRONMENT,
        stdout=out,
        stderr=err,
        _deadline_seconds=5.0,
    )
    assert code == 1
    assert "usage:" not in err.text()
    assert not attempt.exists()


def test_a_missing_standard_input_is_a_bounded_failure(attempt: pathlib.Path) -> None:
    out, err = Collector(), Collector()
    code = cli.run_cli(
        argv=["--state", str(attempt)],
        environ=ENVIRONMENT,
        stdin_fd=None,
        stdout=out,
        stderr=err,
        _transport=ScriptedTransport({}).transport,
        _deadline_seconds=5.0,
    )
    # pytest replaces sys.stdin with an object that has no usable descriptor.
    assert code == 1
    assert err.text().strip() == "stopped: standard input is not available"
    assert not attempt.exists()


@pytest.mark.parametrize(
    "arguments",
    [
        (),
        ("--state",),
        ("--state", "--resume"),
        ("--verbose",),
        ("--state", "path", "extra"),
    ],
)
def test_unrecognised_or_incomplete_arguments_exit_one(
    arguments: tuple[str, ...], attempt: pathlib.Path
) -> None:
    outcome = cli.run_cli(
        argv=list(arguments),
        environ=ENVIRONMENT,
        stdin_fd=os.open(os.devnull, os.O_RDONLY),
        stdout=Collector(),
        stderr=Collector(),
        _transport=ScriptedTransport({}).transport,
        _deadline_seconds=5.0,
    )
    assert outcome == 1


def test_both_modes_at_once_are_refused(attempt: pathlib.Path) -> None:
    out, err = Collector(), Collector()
    descriptor = os.open(os.devnull, os.O_RDONLY)
    try:
        code = cli.run_cli(
            argv=["--state", str(attempt), "--resume", str(attempt)],
            environ=ENVIRONMENT,
            stdin_fd=descriptor,
            stdout=out,
            stderr=err,
            _transport=ScriptedTransport({}).transport,
            _deadline_seconds=5.0,
        )
    finally:
        os.close(descriptor)
    assert code == 1
    assert "exactly one of --state or --resume" in err.text()
    assert not attempt.exists()


def test_missing_configuration_names_only_the_variable(attempt: pathlib.Path) -> None:
    environment = {
        "TEEKIROL_URL": ENVIRONMENT["TEEKIROL_URL"],
        "TEEKIROL_SUBJECT": ENVIRONMENT["TEEKIROL_SUBJECT"],
    }
    outcome = invoke("--state", journal=attempt, environment=environment, script={})
    assert outcome.exit_code == 1
    assert "TEEKIROL_TOKEN" in outcome.stderr
    assert_content_free(outcome.stderr, "standard error")
    assert outcome.stdout == ""
    assert outcome.calls == []
    assert not attempt.exists()


@pytest.mark.parametrize(
    "url",
    [
        "http://partner.example",
        "https://user@partner.example",
        "https://partner.example/v1",
    ],
)
def test_an_unusable_origin_is_refused_before_any_work(
    url: str, attempt: pathlib.Path
) -> None:
    environment = dict(ENVIRONMENT) | {"TEEKIROL_URL": url}
    outcome = invoke("--state", journal=attempt, environment=environment, script={})
    assert outcome.exit_code == 1
    assert outcome.calls == []
    assert not attempt.exists()
    assert_content_free(outcome.stdout + outcome.stderr, "the console output")


# ------------------------------------------------------------- the ordinary flow


def test_the_documented_flow_journals_only_identifiers(attempt: pathlib.Path) -> None:
    outcome = invoke(
        "--state",
        journal=attempt,
        script=script(),
        lines=(MESSAGE_TEXT, VERIFY_CODE),
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert outcome.keys == [
        f"POST {START_PATH}",
        f"POST {MESSAGES_PATH}",
        f"GET {CONVERSATION_PATH}",
        f"POST {VERIFICATION_PATH}",
        f"GET {CONVERSATION_PATH}",
        f"GET {MESSAGES_PATH}",
    ]
    assert outcome.transport.unscripted == []
    # The start key is the caller's own, kept before the first request.
    start_key = outcome.calls[0]["idempotency_key"]
    assert isinstance(start_key, str) and UUID_V4.fullmatch(start_key)
    assert outcome.calls[0]["body"] == b"{}"
    # A message body and a proof body are each sent exactly once.
    message_bodies = [
        call
        for call in outcome.calls
        if call["method"] == "POST" and call["path"] == MESSAGES_PATH
    ]
    assert len(message_bodies) == 1
    sent = json.loads(message_bodies[0]["body"])  # type: ignore[arg-type]
    assert set(sent) == {"clientMessageId", "text"}
    proof_bodies = [
        call
        for call in outcome.calls
        if call["method"] == "POST" and call["path"] == VERIFICATION_PATH
    ]
    assert len(proof_bodies) == 1
    proof = json.loads(proof_bodies[0]["body"])  # type: ignore[arg-type]
    assert proof["challengeId"] == CHALLENGE
    assert UUID_V4.fullmatch(proof["submissionId"])
    # A read carries zero entity bytes.
    for call in outcome.calls:
        if call["method"] == "GET":
            assert call["has_body"] is False
    # A verified page never opens an adviser request.
    assert not [call for call in outcome.calls if call["path"].endswith("/handoff")]
    # The journal carries the origin, the phase and the opaque identifiers only.
    saved = outcome.saved()
    assert set(saved) == {"origin", "phase", "k", "c", "m"}
    assert saved["phase"] == "read"
    assert saved["k"] == start_key
    assert saved["c"] == CONVERSATION
    assert UUID_V4.fullmatch(saved["m"])
    assert journal_mode(attempt) == 0o600
    assert_content_free(attempt.read_text(encoding="utf-8"), "the journal")
    assert_content_free(outcome.stdout, "standard output")
    assert_content_free(outcome.stderr, "standard error")
    # Standard output stays a bounded, public summary.
    for line in outcome.stdout.splitlines():
        assert STDOUT_LINE.fullmatch(line), line
    assert "messages 0" in outcome.stdout
    assert "handoff" not in outcome.stdout


def test_a_verified_page_with_a_continuation_says_so(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
            ("GET", MESSAGES_PATH): [("json", 200, page_body(2, more=True))],
        },
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert "messages 2 more" in outcome.stdout
    assert outcome.keys == [f"GET {CONVERSATION_PATH}", f"GET {MESSAGES_PATH}"]
    assert [call for call in outcome.calls if call["method"] == "POST"] == []


def test_a_resume_reports_the_saved_conversation_before_reading(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [
                ("json", 200, verified_state(handoff={"status": "requested"}))
            ]
        },
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert outcome.stdout.splitlines() == [
        f"conversation {CONVERSATION}",
        "handoff requested",
    ]
    assert outcome.keys == [f"GET {CONVERSATION_PATH}"]


# ------------------------------------------------------- ambiguous write recovery


def test_a_lost_start_pauses_before_any_text_and_repeats_the_same_key(
    attempt: pathlib.Path,
) -> None:
    first = invoke(
        "--state", journal=attempt, script={("POST", START_PATH): [("raise",)]}
    )
    assert first.exit_code == 75
    assert "status commit-unknown" in first.stdout
    assert first.keys == [f"POST {START_PATH}"]
    saved = first.saved()
    assert set(saved) == {"origin", "phase", "k"}
    assert saved["phase"] == "start"
    start_key = saved["k"]

    second = resume(
        attempt,
        script=script(),
        lines=(MESSAGE_TEXT, VERIFY_CODE),
    )
    assert second.exit_code == 0, second.stderr
    assert second.calls[0]["idempotency_key"] == start_key
    assert second.count("POST", START_PATH) == 1
    assert second.saved()["phase"] == "read"


def test_an_unavailable_start_pauses_instead_of_retrying(attempt: pathlib.Path) -> None:
    outcome = invoke(
        "--state",
        journal=attempt,
        script={("POST", START_PATH): [("error", 503, "temporarily_unavailable")]},
        lines=(MESSAGE_TEXT,),
        deadline=1.0,
    )
    assert outcome.exit_code == 75
    assert "status commit-unknown" in outcome.stdout
    assert "--resume repeats the same start key" in outcome.stderr
    assert outcome.keys == [f"POST {START_PATH}"]
    assert outcome.saved()["phase"] == "start"


def test_a_spent_start_key_requires_new_work(attempt: pathlib.Path) -> None:
    outcome = invoke(
        "--state",
        journal=attempt,
        script={("POST", START_PATH): [("error", 409, "replay_unavailable")]},
    )
    assert outcome.exit_code == 2
    assert "status assisted-recovery-required" in outcome.stdout
    assert "--state path" in outcome.stderr
    assert outcome.saved()["phase"] == "start"


def test_a_lost_send_recovers_by_the_bodyless_retry(attempt: pathlib.Path) -> None:
    first = invoke(
        "--state",
        journal=attempt,
        script=script({("POST", MESSAGES_PATH): [("raise",)]}),
        lines=(MESSAGE_TEXT,),
    )
    assert first.exit_code == 75
    saved = first.saved()
    assert saved["phase"] == "send"
    assert saved["c"] == CONVERSATION
    assert UUID_V4.fullmatch(saved["m"])
    assert_content_free(attempt.read_text(encoding="utf-8"), "the journal")

    second = resume(attempt, script=script(), lines=(VERIFY_CODE,))
    assert second.exit_code == 0, second.stderr
    assert second.keys[0] == f"POST {retry_message_path(saved['m'])}"
    assert second.calls[0]["has_body"] is False
    assert second.count("POST", MESSAGES_PATH) == 0
    resumed = second.saved()
    assert resumed["k"] == saved["k"]
    assert resumed["c"] == saved["c"]
    assert resumed["m"] == saved["m"]
    assert resumed["phase"] == "read"


def test_a_definitive_non_admission_retires_the_message_after_a_state_check(
    attempt: pathlib.Path,
) -> None:
    first = invoke(
        "--state",
        journal=attempt,
        script=script({("POST", MESSAGES_PATH): [("raise",)]}),
        lines=(MESSAGE_TEXT,),
    )
    assert first.exit_code == 75
    spent = first.saved()["m"]

    second = resume(
        attempt,
        script={
            ("POST", retry_message_path(spent)): [("error", 409, "intake_not_committed")],
            ("GET", CONVERSATION_PATH): [("json", 200, conversation_state())],
        },
    )
    assert second.exit_code == 2
    assert "status intake-not-committed" in second.stdout
    assert second.keys == [
        f"POST {retry_message_path(spent)}",
        f"GET {CONVERSATION_PATH}",
    ]
    retired = second.saved()
    assert "m" not in retired
    assert retired["phase"] == "read"

    third = resume(attempt, script=script(), lines=(MESSAGE_TEXT, VERIFY_CODE))
    assert third.exit_code == 0, third.stderr
    fresh = json.loads(third.calls[0]["body"])  # type: ignore[arg-type]
    assert (fresh["clientMessageId"] != spent) is True
    assert UUID_V4.fullmatch(fresh["clientMessageId"]) is not None
    assert third.count("POST", retry_message_path(spent)) == 0


def test_a_refused_content_retires_the_message_after_a_state_check(
    attempt: pathlib.Path,
) -> None:
    first = invoke(
        "--state",
        journal=attempt,
        script=script({("POST", MESSAGES_PATH): [("raise",)]}),
        lines=(MESSAGE_TEXT,),
    )
    assert first.exit_code == 75
    spent = first.saved()["m"]
    second = resume(
        attempt,
        script={
            ("POST", retry_message_path(spent)): [("error", 422, "content_refused")],
            ("GET", CONVERSATION_PATH): [("json", 200, conversation_state())],
        },
    )
    assert second.exit_code == 2
    assert "status content-refused" in second.stdout
    assert "m" not in second.saved()
    assert second.saved()["phase"] == "read"


def test_a_message_conflict_stops_without_reusing_the_identifier(
    attempt: pathlib.Path,
) -> None:
    first = invoke(
        "--state",
        journal=attempt,
        script=script({("POST", MESSAGES_PATH): [("raise",)]}),
        lines=(MESSAGE_TEXT,),
    )
    assert first.exit_code == 75
    spent = first.saved()["m"]
    second = resume(
        attempt,
        script={
            ("POST", retry_message_path(spent)): [("error", 409, "message_conflict")]
        },
    )
    assert second.exit_code == 1
    assert "bound to different text" in second.stderr
    assert second.saved()["phase"] == "send"


def test_a_lost_proof_recovers_by_the_exact_bodyless_pair(attempt: pathlib.Path) -> None:
    first = invoke(
        "--state",
        journal=attempt,
        script=script({("POST", VERIFICATION_PATH): [("raise",)]}),
        lines=(MESSAGE_TEXT, VERIFY_CODE),
    )
    assert first.exit_code == 75
    saved = first.saved()
    assert saved["phase"] == "proof"
    assert saved["h"] == CHALLENGE
    assert UUID_V4.fullmatch(saved["s"])
    assert_content_free(attempt.read_text(encoding="utf-8"), "the journal")

    second = resume(
        attempt,
        script=script(
            {("GET", CONVERSATION_PATH): [("json", 200, verified_state())]}
        ),
    )
    assert second.exit_code == 0, second.stderr
    assert second.keys[0] == f"POST {retry_proof_path(saved['h'], saved['s'])}"
    assert second.calls[0]["has_body"] is False
    assert second.count("POST", VERIFICATION_PATH) == 0
    settled = second.saved()
    assert "h" not in settled and "s" not in settled
    assert settled["phase"] == "read"


def test_an_unavailable_replay_never_presents_the_code_again(
    attempt: pathlib.Path,
) -> None:
    write_journal(
        attempt,
        journal_record(
            phase="proof", c=CONVERSATION, m=MESSAGE, h=CHALLENGE, s=START_KEY
        ),
    )
    outcome = resume(
        attempt,
        script={
            ("POST", retry_proof_path(CHALLENGE, START_KEY)): [
                ("error", 409, "verification_unavailable")
            ],
            ("GET", CONVERSATION_PATH): [
                (
                    "json",
                    200,
                    conversation_state(access="locked", verificationState="locked"),
                )
            ],
        },
        lines=(VERIFY_CODE,),
    )
    assert outcome.exit_code == 2
    assert "status assisted-recovery-required" in outcome.stdout
    assert outcome.count("POST", VERIFICATION_PATH) == 0
    retired = outcome.saved()
    assert "h" not in retired and "s" not in retired
    assert retired["phase"] == "read"


def test_an_unavailable_replay_takes_one_fresh_submission_only_when_answerable(
    attempt: pathlib.Path,
) -> None:
    write_journal(
        attempt,
        journal_record(
            phase="proof", c=CONVERSATION, m=MESSAGE, h=CHALLENGE, s=START_KEY
        ),
    )
    outcome = resume(
        attempt,
        script=script(
            {
                ("POST", retry_proof_path(CHALLENGE, START_KEY)): [
                    ("error", 409, "verification_unavailable")
                ],
                ("GET", CONVERSATION_PATH): [
                    ("json", 200, answerable_state()),
                    ("json", 200, verified_state()),
                ],
            }
        ),
        lines=(VERIFY_CODE,),
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert outcome.keys == [
        f"POST {retry_proof_path(CHALLENGE, START_KEY)}",
        f"GET {CONVERSATION_PATH}",
        f"POST {VERIFICATION_PATH}",
        f"GET {CONVERSATION_PATH}",
        f"GET {MESSAGES_PATH}",
    ]
    submissions = [
        json.loads(call["body"])["submissionId"]  # type: ignore[arg-type]
        for call in outcome.calls
        if call["path"] == VERIFICATION_PATH
    ]
    assert len(submissions) == 1
    assert submissions[0] != START_KEY
    assert UUID_V4.fullmatch(submissions[0])


def test_a_refused_fresh_submission_retires_the_pair_and_asks_for_a_person(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script=script(
            {
                ("POST", VERIFICATION_PATH): [
                    ("error", 409, "verification_unavailable")
                ],
                ("GET", CONVERSATION_PATH): [
                    ("json", 200, answerable_state()),
                    (
                        "json",
                        200,
                        conversation_state(
                            access="locked", verificationState="locked"
                        ),
                    ),
                ],
            }
        ),
        lines=(VERIFY_CODE,),
    )
    assert outcome.exit_code == 2
    assert "status verification-unavailable" in outcome.stdout
    retired = outcome.saved()
    assert "h" not in retired and "s" not in retired
    assert retired["phase"] == "read"


# ------------------------------------------------------------- observed handoffs


@pytest.mark.parametrize("status", ["requested", "accepted"])
def test_an_observed_open_handoff_exits_zero(
    status: str, attempt: pathlib.Path
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [
                ("json", 200, verified_state(handoff={"status": status}))
            ]
        },
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert f"handoff {status}" in outcome.stdout
    assert outcome.keys == [f"GET {CONVERSATION_PATH}"]


@pytest.mark.parametrize("status", ["completed", "cancelled"])
def test_an_observed_closed_handoff_requires_assistance(
    status: str, attempt: pathlib.Path
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [
                ("json", 200, verified_state(handoff={"status": status}))
            ]
        },
    )
    assert outcome.exit_code == 2
    assert "status assisted-recovery-required" in outcome.stdout
    assert [call for call in outcome.calls if call["method"] == "POST"] == []


def test_an_in_progress_handoff_falls_through_to_ordinary_state_decisions(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [
                ("json", 200, verified_state(handoff={"status": "in_progress"}))
            ],
            ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
        },
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert "messages 0" in outcome.stdout


# ---------------------------------------------------------------- exit mappings


@pytest.mark.parametrize(
    ("code", "status", "expected", "slug"),
    [
        ("invalid_request", 400, 1, None),
        ("invalid_cursor", 400, 1, None),
        ("invalid_credential", 401, 1, None),
        ("insufficient_scope", 403, 1, None),
        ("verification_required", 403, 2, "assisted-recovery-required"),
        ("not_found", 404, 1, None),
        ("message_conflict", 409, 1, None),
        ("replay_unavailable", 409, 1, None),
        ("verification_unavailable", 409, 2, "verification-unavailable"),
        ("handoff_closed", 409, 2, "assisted-recovery-required"),
        ("turn_pending", 409, 75, "paused"),
        ("payload_too_large", 413, 2, "input-required"),
        ("unsupported_media_type", 415, 1, None),
    ],
)
def test_every_definitive_read_refusal_maps_to_its_documented_exit(
    attempt: pathlib.Path,
    code: str,
    status: int,
    expected: int,
    slug: str | None,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={("GET", CONVERSATION_PATH): [("error", status, code)]},
        deadline=1.0,
    )
    assert outcome.exit_code == expected, (code, outcome.stdout, outcome.stderr)
    if slug is None:
        assert "status" not in outcome.stdout
        assert f"code={code}" in outcome.stderr
    else:
        assert f"status {slug}" in outcome.stdout
    assert outcome.keys == [f"GET {CONVERSATION_PATH}"]


@pytest.mark.parametrize("code", ["rate_limited", "temporarily_unavailable"])
def test_a_rate_limited_or_paused_read_retries_inside_the_budget(
    attempt: pathlib.Path, code: str
) -> None:
    status = 429 if code == "rate_limited" else 503
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [
                ("error", status, code, {"retry-after": "0"}),
                ("json", 200, verified_state()),
            ],
            ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
        },
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert outcome.count("GET", CONVERSATION_PATH) == 2
    assert outcome.keys[-1] == f"GET {MESSAGES_PATH}"


def test_a_rate_limited_read_is_clipped_to_the_remaining_budget(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    started = time.monotonic()
    outcome = resume(
        attempt,
        script={
            ("GET", CONVERSATION_PATH): [
                ("error", 429, "rate_limited", {"retry-after": "600"})
            ]
        },
        deadline=0.4,
    )
    elapsed = time.monotonic() - started
    assert outcome.exit_code == 75
    assert "status paused" in outcome.stdout
    assert elapsed < 5.0, "the read-only wait must stay inside the budget"
    assert outcome.count("GET", CONVERSATION_PATH) == 1


def test_a_lost_read_is_retried_with_backoff_until_the_budget_ends(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    started = time.monotonic()
    outcome = resume(
        attempt,
        script={("GET", CONVERSATION_PATH): [("raise",)]},
        deadline=0.7,
    )
    elapsed = time.monotonic() - started
    assert outcome.exit_code == 75
    assert "status paused" in outcome.stdout
    assert elapsed < 5.0
    assert outcome.count("GET", CONVERSATION_PATH) >= 2
    assert outcome.saved()["phase"] == "read"


def test_a_rate_limited_write_is_not_retried(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record(phase="send", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("POST", retry_message_path(MESSAGE)): [
                ("error", 429, "rate_limited", {"retry-after": "0"})
            ]
        },
        deadline=2.0,
    )
    assert outcome.exit_code == 1
    assert outcome.count("POST", retry_message_path(MESSAGE)) == 1
    assert outcome.saved()["phase"] == "send"


def test_a_turn_pending_write_pauses_for_a_resume(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record(phase="send", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("POST", retry_message_path(MESSAGE)): [("error", 409, "turn_pending")]
        },
    )
    assert outcome.exit_code == 75
    assert "status paused" in outcome.stdout
    assert outcome.saved()["phase"] == "send"


def test_a_temporarily_unavailable_write_is_ambiguous(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record(phase="send", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={
            ("POST", retry_message_path(MESSAGE)): [
                ("error", 503, "temporarily_unavailable")
            ]
        },
    )
    assert outcome.exit_code == 75
    assert "status commit-unknown" in outcome.stdout
    assert "without a body" in outcome.stderr


def test_an_unexpected_success_shape_is_a_failure_without_a_retry(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    outcome = resume(
        attempt,
        script={("GET", CONVERSATION_PATH): [("json", 201, {"unexpected": True})]},
    )
    assert outcome.exit_code == 1
    assert "invalid_response" in outcome.stderr
    assert outcome.count("GET", CONVERSATION_PATH) == 1


def test_a_stalled_write_past_the_budget_is_commit_unknown(
    attempt: pathlib.Path,
) -> None:
    started = time.monotonic()
    outcome = invoke(
        "--state",
        journal=attempt,
        script={("POST", START_PATH): [("stall", 30)]},
        deadline=0.4,
    )
    elapsed = time.monotonic() - started
    assert outcome.exit_code == 75
    assert "status commit-unknown" in outcome.stdout
    assert elapsed < 5.0, "the invocation budget must end the write promptly"
    assert outcome.count("POST", START_PATH) == 1
    assert outcome.saved()["phase"] == "start"


# --------------------------------------------------------------------- input


def test_queued_protected_lines_survive_across_prompts(attempt: pathlib.Path) -> None:
    outcome = invoke(
        "--state",
        journal=attempt,
        script=script(),
        lines=(MESSAGE_TEXT, VERIFY_CODE),
    )
    assert outcome.exit_code == 0, outcome.stderr
    sent = json.loads(outcome.calls[1]["body"])  # type: ignore[arg-type]
    assert (sent["text"] == MESSAGE_TEXT) is True
    proof = json.loads(outcome.calls[3]["body"])  # type: ignore[arg-type]
    assert (proof["code"] == VERIFY_CODE) is True
    # Canary assertions stay boolean: a failure never prints the value.
    assert (MESSAGE_TEXT in outcome.stderr) is False
    assert (VERIFY_CODE in outcome.stderr) is False


def test_eof_and_blank_input_ask_for_fresh_input(attempt: pathlib.Path) -> None:
    empty = invoke("--state", journal=attempt, script=script(), lines=())
    assert empty.exit_code == 2
    assert "status input-required" in empty.stdout
    assert empty.saved()["phase"] == "read"
    assert empty.count("POST", MESSAGES_PATH) == 0

    blank = invoke(
        "--state",
        journal=attempt.parent / "second.json",
        script=script(),
        lines=("   ",),
    )
    assert blank.exit_code == 2
    assert "status input-required" in blank.stdout


def test_oversized_input_is_a_bounded_failure(attempt: pathlib.Path) -> None:
    outcome = invoke(
        "--state",
        journal=attempt,
        script=script(),
        lines=("x" * 8_001,),
    )
    assert outcome.exit_code == 1
    assert "documented limit" in outcome.stderr
    assert outcome.saved()["phase"] == "read"
    assert outcome.count("POST", MESSAGES_PATH) == 0


def test_a_line_beyond_the_bound_is_refused_without_discarding_a_queue(
    attempt: pathlib.Path,
) -> None:
    outcome = invoke(
        "--state",
        journal=attempt,
        script=script(),
        lines=("z" * 40_000, MESSAGE_TEXT, VERIFY_CODE),
    )
    assert outcome.exit_code == 1
    assert "documented limit" in outcome.stderr
    assert outcome.count("POST", MESSAGES_PATH) == 0
    assert outcome.saved()["phase"] == "read"


def test_a_nonblocking_setup_failure_fails_closed(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A descriptor that cannot be made nonblocking never falls back to a read."""

    def unavailable(descriptor: int) -> bool:
        raise OSError(errno.EINVAL, "synthetic blocking query failure")

    monkeypatch.setattr(os, "get_blocking", unavailable)
    started = time.monotonic()
    outcome = invoke(
        "--state",
        journal=attempt,
        script={("POST", START_PATH): [("json", 201, create_start_body())]},
        hold=True,
        deadline=20.0,
    )
    elapsed = time.monotonic() - started
    assert outcome.exit_code == 1
    assert "standard input cannot be watched" in outcome.stderr
    assert outcome.stderr.count("cannot be watched") == 1
    assert elapsed < 5.0, "a watch setup failure must not wait for the budget"
    assert outcome.count("POST", MESSAGES_PATH) == 0
    assert outcome.saved()["phase"] == "read"


def test_a_standard_input_io_error_is_a_failure(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real_read = os.read

    def failing_read(descriptor: int, length: int) -> bytes:
        if descriptor == watched["fd"]:
            raise OSError(errno.EIO, "synthetic input failure")
        return real_read(descriptor, length)

    watched: dict[str, int] = {}
    descriptor, writer = pipe_lines((MESSAGE_TEXT,), hold=True)
    watched["fd"] = descriptor
    monkeypatch.setattr(os, "read", failing_read)
    out, err = Collector(), Collector()
    try:
        code = cli.run_cli(
            argv=["--state", str(attempt)],
            environ=ENVIRONMENT,
            stdin_fd=descriptor,
            stdout=out,
            stderr=err,
            _transport=ScriptedTransport(
                {("POST", START_PATH): [("json", 201, create_start_body())]}
            ).transport,
            _deadline_seconds=20.0,
        )
    finally:
        os.close(writer)
        os.close(descriptor)
    assert code == 1
    assert "standard input cannot be read" in err.text()
    assert err.text().count("cannot be read") == 1
    assert "status" not in out.text()


def test_a_terminal_without_protected_input_stops_without_http(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No POSIX terminal primitives means a fixed exit, not a plain read."""
    master, slave = terminal_pair()
    journal_path = tmp_path / "attempt.json"
    write_journal(
        journal_path, journal_record(phase="read", c=CONVERSATION, m=MESSAGE)
    )
    transport = ScriptedTransport(
        {("GET", CONVERSATION_PATH): [("json", 200, answerable_state())]}
    )
    out, err = Collector(), Collector()
    monkeypatch.setattr(terminal_module, "termios", None)
    try:
        code = cli.run_cli(
            argv=["--resume", str(journal_path)],
            environ=ENVIRONMENT,
            stdin_fd=slave,
            stdout=out,
            stderr=err,
            _transport=transport.transport,
            _deadline_seconds=10.0,
        )
        restored = echo_enabled(slave)
    finally:
        os.close(master)
        os.close(slave)
    assert code == 1
    assert err.text().strip() == (
        "stopped: protected input is not available on this terminal"
    )
    assert restored is True, "echo was never disabled, so it stays enabled"
    assert transport.count("POST", VERIFICATION_PATH) == 0
    assert read_journal(journal_path)["phase"] == "proof"


def test_a_slow_durable_setup_does_not_replenish_the_budget(
    attempt: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Validation, the flush and the lock all spend the one invocation budget."""
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    real_read = cli.AttemptJournal.read

    def slow_read(self: object, origin: str) -> object:
        record = real_read(self, origin)  # type: ignore[arg-type]
        time.sleep(0.5)
        return record

    monkeypatch.setattr(cli.AttemptJournal, "read", slow_read)
    outcome = invoke("--resume", journal=attempt, script=script(), deadline=0.3)
    assert outcome.exit_code == 75
    assert "status paused" in outcome.stdout
    assert outcome.calls == [], "no request may be made once the budget is gone"
    assert outcome.saved()["phase"] == "read"


def test_the_exact_utf16_text_bound_is_preserved_for_a_multibyte_line(
    attempt: pathlib.Path,
) -> None:
    """The byte bound never preempts the exact UTF-16 unit bound it protects."""
    boundary = "\U0001f9ea" * 4_000  # 4 UTF-8 bytes, 2 UTF-16 units each.
    outcome = invoke(
        "--state",
        journal=attempt,
        script=script(),
        lines=(boundary, VERIFY_CODE),
    )
    assert outcome.exit_code == 0, outcome.stderr
    sent = json.loads(outcome.calls[1]["body"])  # type: ignore[arg-type]
    assert utf16_units(sent["text"]) == 8_000

    over = invoke(
        "--state",
        journal=attempt.parent / "over.json",
        script=script(),
        lines=(boundary + "\U0001f9ea", VERIFY_CODE),
    )
    assert over.exit_code == 1
    assert "documented limit" in over.stderr
    assert over.count("POST", MESSAGES_PATH) == 0


def test_a_held_pipe_pauses_at_the_budget_and_keeps_the_state(
    attempt: pathlib.Path,
) -> None:
    started = time.monotonic()
    outcome = invoke(
        "--state",
        journal=attempt,
        script={("POST", START_PATH): [("json", 201, create_start_body())]},
        hold=True,
        deadline=0.4,
    )
    elapsed = time.monotonic() - started
    assert outcome.exit_code == 75
    assert "status paused" in outcome.stdout
    assert "message text: " in outcome.stderr
    assert elapsed < 5.0, "a held prompt must not stall teardown"
    assert outcome.saved()["phase"] == "read"
    assert outcome.saved()["c"] == CONVERSATION
    assert "m" not in outcome.saved()


def test_a_hidden_prompt_restores_the_terminal_at_the_budget(
    tmp_path: pathlib.Path,
) -> None:
    master, slave = terminal_pair()
    journal_path = tmp_path / "attempt.json"
    write_journal(
        journal_path, journal_record(phase="read", c=CONVERSATION, m=MESSAGE)
    )
    transport = ScriptedTransport(
        {("GET", CONVERSATION_PATH): [("json", 200, answerable_state())]}
    )
    exit_codes: list[int] = []
    observed_hidden: list[bool] = []
    stdout, stderr = Collector(), Collector()

    def run() -> None:
        exit_codes.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=stdout,
                stderr=stderr,
                _transport=transport.transport,
                _deadline_seconds=1.0,
            )
        )

    try:
        worker = threading.Thread(target=run)
        worker.start()
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline and not observed_hidden:
            if echo_enabled(slave) is False:
                observed_hidden.append(True)
            time.sleep(0.005)
        worker.join(timeout=30.0)
        assert not worker.is_alive(), "the prompt must not outlive the budget"
        assert echo_enabled(slave) is True, "the terminal must be restored"
    finally:
        os.close(master)
        os.close(slave)
    assert observed_hidden == [True], "a hidden prompt must disable terminal echo"
    assert exit_codes == [75]
    assert "verification code (not echoed): " in stderr.text()
    assert "status paused" in stdout.text()
    # The same durable proof record survives, and the code was never presented.
    saved = read_journal(journal_path)
    assert saved["phase"] == "proof"
    assert saved["h"] == CHALLENGE
    assert UUID_V4.fullmatch(saved["s"]) is not None
    assert transport.count("POST", VERIFICATION_PATH) == 0


# ------------------------------------------------------- protected proof restore

#: The real call the test-side fault wrapper delegates to.
real_setattr = termios.tcsetattr


def wait_for_prompt(collector: Collector, needle: str, timeout: float = 20.0) -> None:
    """Wait until an in-process run has written one prompt to its stderr."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if needle in collector.text():
            return
        time.sleep(0.01)
    raise AssertionError("the expected prompt did not appear in time")


class SetattrFault:
    """A test-side ``termios.tcsetattr`` that fails at named calls.

    The call is classified by the saved ``ECHO`` bit, so the faulting step is the
    setup or the restoration itself and never depends on an ordinal arithmetic the
    production code controls. Unless the outcome is an interrupt, the real call
    runs first: that models the documented case where the attributes changed even
    though the call never confirmed it. ``interrupt`` raises the built-in
    ``InterruptedError`` and ``interrupt-native`` the native ``termios.error``
    shape, whose number lives in ``args[0]`` and which is not an ``OSError``.
    """

    def __init__(self, plan: dict[tuple[str, int], str]) -> None:
        self._plan = plan
        self._counters = {"setup": 0, "restore": 0}
        self.calls: list[tuple[str, int]] = []

    def __call__(self, descriptor: int, when: int, attributes: list[int]) -> None:
        hidden = not bool(attributes[3] & termios.ECHO)
        kind = "setup" if hidden else "restore"
        self._counters[kind] += 1
        ordinal = self._counters[kind]
        self.calls.append((kind, ordinal))
        outcome = self._plan.get((kind, ordinal))
        if outcome == "interrupt":
            raise InterruptedError(errno.EINTR, "synthetic interrupt")
        if outcome == "interrupt-native":
            raise termios.error(errno.EINTR, "synthetic interrupt")
        real_setattr(descriptor, when, attributes)
        if outcome == "error":
            raise OSError(errno.EIO, "synthetic terminal failure")

    def of(self, kind: str) -> int:
        return sum(1 for entry, _ in self.calls if entry == kind)


def install_setattr_fault(
    monkeypatch: pytest.MonkeyPatch, plan: dict[tuple[str, int], str]
) -> SetattrFault:
    fault = SetattrFault(plan)
    monkeypatch.setattr(terminal_module.termios, "tcsetattr", fault)
    return fault


def answerable_script() -> dict[tuple[str, str], list[object]]:
    """One answerable state, then one accepted proof and the verified page."""
    return {
        ("GET", CONVERSATION_PATH): [
            ("json", 200, answerable_state()),
            ("json", 200, verified_state()),
        ],
        ("POST", VERIFICATION_PATH): [("json", 200, {"outcome": "verified"})],
        ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
    }


def proof_attempt(tmp_path: pathlib.Path) -> pathlib.Path:
    """A journal already holding the saved proof pair, as an interruption leaves it."""
    journal_path = tmp_path / "attempt.json"
    write_journal(
        journal_path, journal_record(phase="read", c=CONVERSATION, m=MESSAGE)
    )
    return journal_path


@pytest.mark.parametrize("shape", ["interrupt", "interrupt-native"])
def test_a_recovered_interrupt_on_restoration_still_submits_once(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch, shape: str
) -> None:
    """Both native EINTR shapes are retried, and the same read still submits."""
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(
        monkeypatch, {("restore", 1): shape, ("restore", 2): shape}
    )
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    transport = ScriptedTransport(answerable_script())
    try:
        worker_error: list[BaseException] = []

        def run() -> None:
            try:
                exit_codes.append(
                    cli.run_cli(
                        argv=["--resume", str(journal_path)],
                        environ=ENVIRONMENT,
                        stdin_fd=slave,
                        stdout=out,
                        stderr=err,
                        _transport=transport.transport,
                        _deadline_seconds=20.0,
                    )
                )
            except BaseException as error:  # pragma: no cover - reported below
                worker_error.append(error)

        exit_codes: list[int] = []
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, "verification code (not echoed): ")
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        worker.join(timeout=30.0)
        assert not worker.is_alive()
        assert worker_error == []
        restored = echo_enabled(slave)
    finally:
        os.close(master)
        os.close(slave)
    assert exit_codes == [0], err.text()
    assert fault.of("restore") == 3, "two interrupted calls and the successful retry"
    assert restored is True
    assert transport.count("POST", VERIFICATION_PATH) == 1


def test_a_persistently_unrestorable_terminal_discards_the_code(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed restoration is a bounded exit 1 with no submission and no change."""
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(
        monkeypatch, {("restore", 1): "error", ("restore", 2): "error"}
    )
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    outcome: list[int] = []

    def run() -> None:
        outcome.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=20.0,
            )
        )

    try:
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, "verification code (not echoed): ")
        before = journal_path.read_bytes()
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        worker.join(timeout=30.0)
        after = journal_path.read_bytes()
    finally:
        os.close(master)
        os.close(slave)
    assert outcome == [1], err.text()
    assert err.text().count(
        "stopped: the terminal could not be restored, so the proof was discarded"
    ) == 1
    assert VERIFY_CODE not in err.text()
    assert transport.count("POST", VERIFICATION_PATH) == 0
    assert after == before, "the saved proof phase and identifiers are untouched"
    saved = read_journal(journal_path)
    assert saved["phase"] == "proof" and saved["h"] == CHALLENGE
    assert fault.of("restore") == 2, "the prompt attempt and the teardown repair"


def test_teardown_repairs_a_terminal_the_prompt_could_not_confirm(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A late repair restores the terminal, and it still cannot release the code."""
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(monkeypatch, {("restore", 1): "error"})
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    outcome: list[int] = []

    def run() -> None:
        outcome.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=20.0,
            )
        )

    try:
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, "verification code (not echoed): ")
        before = journal_path.read_bytes()
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        worker.join(timeout=30.0)
        after = journal_path.read_bytes()
        restored = echo_enabled(slave)
    finally:
        os.close(master)
        os.close(slave)
    assert outcome == [1], err.text()
    assert restored is True, "teardown repaired the terminal"
    assert fault.of("restore") == 2
    assert transport.count("POST", VERIFICATION_PATH) == 0
    assert after == before


def test_a_setup_fault_never_reads_the_protected_line(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed hide is the fixed exit 1, before the prompt and before any read."""
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(monkeypatch, {("setup", 1): "error"})
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    try:
        # The code is queued *before* the invocation starts, so a single read of
        # the descriptor would have consumed it.
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        exit_code = cli.run_cli(
            argv=["--resume", str(journal_path)],
            environ=ENVIRONMENT,
            stdin_fd=slave,
            stdout=out,
            stderr=err,
            _transport=transport.transport,
            _deadline_seconds=20.0,
        )
        still_queued = queued_input(slave, timeout=0.2)
    finally:
        os.close(master)
        os.close(slave)
    assert exit_code == 1
    assert err.text().strip() == (
        "stopped: protected input is not available on this terminal"
    )
    assert "verification code" not in err.text()
    assert fault.of("setup") == 1 and fault.of("restore") == 1
    assert still_queued.startswith(VERIFY_CODE.encode("utf-8")), still_queued
    assert transport.count("POST", VERIFICATION_PATH) == 0


def test_an_interrupted_setup_is_retried_and_completes(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(monkeypatch, {("setup", 1): "interrupt"})
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    outcome: list[int] = []

    def run() -> None:
        outcome.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=20.0,
            )
        )

    try:
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, "verification code (not echoed): ")
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        worker.join(timeout=30.0)
    finally:
        os.close(master)
        os.close(slave)
    assert outcome == [0], err.text()
    assert fault.of("setup") == 2
    assert transport.count("POST", VERIFICATION_PATH) == 1


def test_a_read_failure_keeps_its_outcome_and_restores_the_terminal(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An oversized line is the documented limit failure, not a proof submission."""
    journal_path = proof_attempt(tmp_path)
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    outcome: list[int] = []

    def run() -> None:
        outcome.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=20.0,
            )
        )

    try:
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, "verification code (not echoed): ")
        os.write(master, (("9" * 400) + "\n").encode("utf-8"))
        worker.join(timeout=30.0)
        restored = echo_enabled(slave)
    finally:
        os.close(master)
        os.close(slave)
    assert outcome == [1], err.text()
    assert "documented limit" in err.text()
    assert restored is True
    assert transport.count("POST", VERIFICATION_PATH) == 0


def test_the_helper_retries_only_an_interrupted_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Both native EINTR shapes repeat; a refusal or another number does not."""
    master, slave = terminal_pair()
    state: dict[str, object] = {"armed": False, "count": 0, "error": None}

    def scripted(descriptor: int, when: int, attributes: list[int]) -> None:
        if not state["armed"]:
            real_setattr(descriptor, when, attributes)
            return
        state["count"] = int(state["count"]) + 1
        if state["count"] == 1:
            raise state["error"]  # type: ignore[misc]
        real_setattr(descriptor, when, attributes)

    monkeypatch.setattr(terminal_module.termios, "tcsetattr", scripted)
    try:
        outcome: list[bool] = []
        for error, expected_calls in (
            (InterruptedError(errno.EINTR, "synthetic interrupt"), 2),
            (termios.error(errno.EINTR, "synthetic interrupt"), 2),
            (OSError(errno.EINTR, "synthetic interrupt"), 2),
            (OSError(errno.EIO, "synthetic terminal failure"), 1),
        ):
            protection = terminal_module.ProtectedTerminal(slave)
            protection.hide()
            state.update(armed=True, count=0, error=error)
            outcome.append(protection.restore())
            state["armed"] = False
            assert state["count"] == expected_calls, error
        assert outcome == [True, True, True, False]
    finally:
        os.close(master)
        os.close(slave)


def test_a_setup_fault_that_changed_the_attributes_is_repaired(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed hide can already have changed the settings; teardown restores them."""
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(monkeypatch, {("setup", 1): "error"})
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    try:
        before = terminal_attributes(slave)
        # Queued before the run: a failed hide must never consume it.
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        exit_code = cli.run_cli(
            argv=["--resume", str(journal_path)],
            environ=ENVIRONMENT,
            stdin_fd=slave,
            stdout=out,
            stderr=err,
            _transport=transport.transport,
            _deadline_seconds=20.0,
        )
        after = terminal_attributes(slave)
        still_queued = queued_input(slave, timeout=0.2)
    finally:
        os.close(master)
        os.close(slave)
    assert exit_code == 1
    assert err.text().strip() == (
        "stopped: protected input is not available on this terminal"
    )
    assert after == before, "teardown restored the exact settings"
    # The setup call, then the one teardown repair it made possible.
    assert fault.of("setup") == 1 and fault.of("restore") == 1
    assert still_queued.startswith(VERIFY_CODE.encode("utf-8")), still_queued
    assert transport.count("POST", VERIFICATION_PATH) == 0


class InvocationClock:
    """The cli module's monotonic clock, which one test advances on cue."""

    def __init__(self) -> None:
        self._origin = time.monotonic()
        self.offset = 0.0

    def monotonic(self) -> float:
        return self._origin + self.offset


@pytest.mark.parametrize("supplied", ["eof", "blank"])
def test_no_usable_proof_input_keeps_its_outcome_when_the_restore_fails(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch, supplied: str
) -> None:
    """End of input and a blank line stay input outcomes, restore or not."""
    journal_path = proof_attempt(tmp_path)
    fault = install_setattr_fault(monkeypatch, {("restore", 1): "error"})
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    outcome: list[int] = []

    def run() -> None:
        outcome.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=20.0,
            )
        )

    restored: bool | None = None
    try:
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, PROOF_PROMPT)
        if supplied == "eof":
            # Closing the master is how a terminal reports end of input; the slave
            # then has no settings left to inspect, so the attempt count is the
            # evidence that the teardown repair ran.
            os.close(master)
            master = -1
        else:
            os.write(master, b"\n")
        worker.join(timeout=30.0)
        assert not worker.is_alive()
        if master >= 0:
            restored = echo_enabled(slave)
    finally:
        if master >= 0:
            os.close(master)
        os.close(slave)
    assert outcome == [2], err.text()
    assert "status input-required" in out.text()
    assert "the proof was discarded" not in err.text()
    assert VERIFY_CODE not in err.text()
    if restored is not None:
        assert restored is True, "the teardown repair still put the terminal back"
    # The prompt attempt and the teardown repair: no third read of the input.
    assert fault.of("restore") == 2
    assert transport.count("POST", VERIFICATION_PATH) == 0
    saved = read_journal(journal_path)
    assert saved["phase"] == "proof" and saved["h"] == CHALLENGE


def test_a_proof_that_crosses_the_budget_after_restoring_is_never_submitted(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A successful restore can spend the budget without any suspension.

    The restore is synchronous, so the deadline can pass between the read and the
    submission. Nothing was dispatched, so that pause neither submits the code nor
    claims an unknown commit.
    """
    journal_path = proof_attempt(tmp_path)
    fault = SetattrFault({})
    clock = InvocationClock()
    monkeypatch.setattr(cli, "time", clock)

    def advance_after_restore(
        descriptor: int, when: int, attributes: list[int]
    ) -> None:
        fault(descriptor, when, attributes)
        if fault.calls and fault.calls[-1][0] == "restore":
            clock.offset = 61.0

    monkeypatch.setattr(terminal_module.termios, "tcsetattr", advance_after_restore)
    transport = ScriptedTransport(answerable_script())
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    outcome: list[int] = []

    def run() -> None:
        outcome.append(
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=60.0,
            )
        )

    try:
        worker = threading.Thread(target=run)
        worker.start()
        wait_for_prompt(err, PROOF_PROMPT)
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        worker.join(timeout=30.0)
        assert not worker.is_alive()
    finally:
        os.close(master)
        os.close(slave)
    assert outcome == [75], err.text()
    assert "status paused" in out.text()
    assert "commit-unknown" not in out.text()
    assert "during a write" not in err.text()
    assert "invocation budget expired" in err.text()
    assert VERIFY_CODE not in err.text()
    assert fault.of("restore") == 1, "the successful restore is not repeated"
    assert transport.count("POST", VERIFICATION_PATH) == 0
    saved = read_journal(journal_path)
    assert saved["phase"] == "proof" and saved["h"] == CHALLENGE


def test_an_interrupted_terminal_repair_still_releases_the_input_and_the_lock(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Teardown is repair only: an interrupt there frees the descriptor and lock."""
    journal_path = proof_attempt(tmp_path)
    transport = ScriptedTransport(answerable_script())

    def interrupted(protection: object) -> bool:
        raise KeyboardInterrupt

    monkeypatch.setattr(terminal_module.ProtectedTerminal, "cleanup", interrupted)
    master, slave = terminal_pair()
    out, err = Collector(), Collector()
    try:
        # The code is queued before the run, so the prompt itself succeeds.
        os.write(master, f"{VERIFY_CODE}\n".encode("utf-8"))
        with pytest.raises(KeyboardInterrupt):
            cli.run_cli(
                argv=["--resume", str(journal_path)],
                environ=ENVIRONMENT,
                stdin_fd=slave,
                stdout=out,
                stderr=err,
                _transport=transport.transport,
                _deadline_seconds=20.0,
            )
        blocking = os.get_blocking(slave)
        lock = directory_lock_state(journal_path)
    finally:
        os.close(master)
        os.close(slave)
    assert blocking is True, "the descriptor's previous blocking mode is restored"
    assert lock == "free", "the attempt lock is released"
    assert transport.count("POST", VERIFICATION_PATH) == 1


def test_the_private_settings_representation_hides_the_origin() -> None:
    settings = cli.require_settings(dict(ENVIRONMENT))
    assert settings.origin == ORIGIN
    text = repr(settings)
    assert (ORIGIN in text) is False
    assert ("127.0.0.1" in text) is False
    assert (TOKEN in text) is False
    assert (SUBJECT in text) is False


def test_the_typed_failure_map_is_closed() -> None:
    """Every documented failure class has one explicit exit and status."""
    from teekirol_conversations import (
        ConversationsAbortError,
        ConversationsError,
        ConversationsInputError,
        ConversationsNetworkError,
        ConversationsResponseError,
    )

    cases = [
        (ConversationsAbortError("synthetic", commit_unknown=False), 75, "commit-unknown"),
        (ConversationsInputError("synthetic"), 1, None),
        (
            ConversationsResponseError(
                "synthetic", status=200, request_id=None, commit_unknown=False
            ),
            1,
            None,
        ),
        (
            ConversationsNetworkError("synthetic", commit_unknown=True),
            75,
            "commit-unknown",
        ),
        (ConversationsNetworkError("synthetic", commit_unknown=False), 1, None),
        (
            ConversationsError(
                "synthetic", status=401, code="invalid_credential"
            ),
            1,
            None,
        ),
        (
            ConversationsError("synthetic", status=429, code="rate_limited"),
            1,
            None,
        ),
        (
            ConversationsError(
                "synthetic", status=409, code="turn_pending"
            ),
            75,
            "paused",
        ),
    ]
    for error, expected_exit, expected_status in cases:
        mapped = cli.translate(error)
        assert mapped.exit_code == expected_exit, error.code
        assert mapped.status == expected_status, error.code
        # A diagnostic is rebuilt from known values, never from the raw message.
        assert ("synthetic" in (mapped.diagnostic or "")) is False


# ---------------------------------------------------------------- configuration


def test_an_existing_state_path_is_refused_for_new_work(attempt: pathlib.Path) -> None:
    write_journal(attempt, journal_record())
    before = attempt.read_bytes()
    outcome = invoke("--state", journal=attempt, script={})
    assert outcome.exit_code == 1
    assert "--resume" in outcome.stderr
    assert outcome.calls == []
    assert attempt.read_bytes() == before


def test_a_journal_that_is_not_private_is_refused_before_http(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(), 0o644)
    outcome = invoke("--resume", journal=attempt, script={})
    assert outcome.exit_code == 1
    assert "0600" in outcome.stderr
    assert outcome.calls == []
    assert journal_mode(attempt) == 0o644


def test_a_journal_with_an_unknown_field_is_refused_without_echoing_it(
    attempt: pathlib.Path,
) -> None:
    sentinel = "synthetic-sentinel-that-must-not-be-echoed"
    write_journal(attempt, journal_record(text=sentinel))
    outcome = invoke("--resume", journal=attempt, script={})
    assert outcome.exit_code == 1
    assert sentinel not in outcome.stderr
    assert sentinel not in outcome.stdout
    assert outcome.calls == []


def test_a_foreign_origin_and_a_wrong_phase_shape_are_refused(
    attempt: pathlib.Path,
) -> None:
    write_journal(attempt, journal_record(origin="http://127.0.0.1:19999"))
    changed = invoke("--resume", journal=attempt, script={})
    assert changed.exit_code == 1
    assert "origin" in changed.stderr
    assert changed.calls == []

    write_journal(attempt, journal_record(phase="send"))
    malformed = invoke("--resume", journal=attempt, script={})
    assert malformed.exit_code == 1
    assert malformed.calls == []


def test_a_resume_compares_the_canonical_origin(attempt: pathlib.Path) -> None:
    """A differently spelled origin of the same fixture matches the journal."""
    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    spelled = "HTTP://127.0.0.1:18471/"
    environment = dict(ENVIRONMENT) | {"TEEKIROL_URL": spelled}
    outcome = invoke(
        "--resume",
        journal=attempt,
        script={
            ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
            ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
        },
        environment=environment,
    )
    assert outcome.exit_code == 0, outcome.stderr
    assert outcome.keys == [f"GET {CONVERSATION_PATH}", f"GET {MESSAGES_PATH}"]
    assert outcome.saved()["origin"] == ORIGIN


def test_a_second_writer_fails_before_http(attempt: pathlib.Path) -> None:
    from cli_support import hold_directory_lock, release_lock

    write_journal(attempt, journal_record(phase="read", c=CONVERSATION, m=MESSAGE))
    descriptor = hold_directory_lock(attempt)
    try:
        outcome = invoke("--resume", journal=attempt, script=script())
    finally:
        release_lock(descriptor)
    assert outcome.exit_code == 1
    assert "lock" in outcome.stderr
    assert outcome.calls == []


# ------------------------------------------------------- the installed console


def test_the_installed_console_runs_the_documented_journey(
    tmp_path: pathlib.Path,
) -> None:
    journal_path = tmp_path / "attempt.json"
    with LoopbackFixture(script()) as fixture:
        ran = run_console(
            "--state",
            str(journal_path),
            origin=fixture.origin,
            input_text=f"{MESSAGE_TEXT}\n{VERIFY_CODE}\n",
        )
        keys = fixture.keys()
        requests = fixture.requests
        assert fixture.unscripted == []
    assert ran.returncode == 0, ran.stderr
    assert keys == [
        f"POST {START_PATH}",
        f"POST {MESSAGES_PATH}",
        f"GET {CONVERSATION_PATH}",
        f"POST {VERIFICATION_PATH}",
        f"GET {CONVERSATION_PATH}",
        f"GET {MESSAGES_PATH}",
    ]
    saved = read_journal(journal_path)
    assert saved["origin"] == fixture.origin
    assert saved["phase"] == "read"
    assert saved["c"] == CONVERSATION
    assert saved["k"] == requests[0]["idempotency_key"]
    assert journal_mode(journal_path) == 0o600
    assert_content_free(journal_path.read_text(encoding="utf-8"), "the journal")
    assert_content_free(ran.stdout, "standard output")
    assert_content_free(ran.stderr, "standard error")
    for line in ran.stdout.splitlines():
        assert STDOUT_LINE.fullmatch(line), line
    assert "handoff" not in ran.stdout
    assert not [key for key in keys if key.endswith("/handoff")]


def test_the_installed_console_recovers_a_dropped_loopback_answer(
    tmp_path: pathlib.Path,
) -> None:
    journal_path = tmp_path / "attempt.json"
    with LoopbackFixture({("POST", START_PATH): [("drop",)]}) as fixture:
        lost = run_console("--state", str(journal_path), origin=fixture.origin)
        assert lost.returncode == 75
        assert "status commit-unknown" in lost.stdout
        saved = read_journal(journal_path)
        assert saved["phase"] == "start"
        assert set(saved) == {"origin", "phase", "k"}
        start_key = saved["k"]

        fixture.rescript(script())
        resumed = run_console(
            "--resume",
            str(journal_path),
            origin=fixture.origin,
            input_text=f"{MESSAGE_TEXT}\n{VERIFY_CODE}\n",
        )
        assert resumed.returncode == 0, resumed.stderr
        # The lost attempt and the resume sent the identical stored key once each.
        assert fixture.count("POST", START_PATH) == 2
        assert fixture.requests[0]["idempotency_key"] == start_key
        assert fixture.requests[1]["idempotency_key"] == start_key
        assert fixture.count("POST", MESSAGES_PATH) == 1
    assert read_journal(journal_path)["phase"] == "read"


def test_the_installed_console_never_replays_a_message_or_a_code(
    tmp_path: pathlib.Path,
) -> None:
    journal_path = tmp_path / "attempt.json"
    losing = script({("POST", VERIFICATION_PATH): [("drop",)]})
    with LoopbackFixture(losing) as fixture:
        lost = run_console(
            "--state",
            str(journal_path),
            origin=fixture.origin,
            input_text=f"{MESSAGE_TEXT}\n{VERIFY_CODE}\n",
        )
        assert lost.returncode == 75
        assert "status commit-unknown" in lost.stdout
        saved = read_journal(journal_path)
        assert saved["phase"] == "proof"
        assert saved["h"] == CHALLENGE and saved["s"]
        assert_content_free(journal_path.read_text(encoding="utf-8"), "the journal")
        # The message body was sent once and the code once, before the loss.
        assert fixture.count("POST", MESSAGES_PATH) == 1
        assert fixture.count("POST", VERIFICATION_PATH) == 1
        code_body = fixture.requests[-1]
        assert code_body["has_body"] is True

        settled_before = len(fixture.requests)
        fixture.rescript(
            script({("GET", CONVERSATION_PATH): [("json", 200, verified_state())]})
        )
        resumed = run_console("--resume", str(journal_path), origin=fixture.origin)
        assert resumed.returncode == 0, resumed.stderr
        # The resumed process retries the saved pair first, under the exact full
        # path built from the journal's H and S: no other proof attempt, no fresh
        # code and no earlier request can precede it.
        retry = fixture.requests[settled_before]
        assert retry["method"] == "POST"
        assert retry["path"] == retry_proof_path(saved["h"], saved["s"])
        assert retry["has_body"] is False
        assert retry["body_length"] == 0, "the retry carries no code and no bytes"
        assert retry["challenge_id"] is None and retry["submission_id"] is None
        # After that one retry only the intended settle reads happen, and nothing
        # else at all is sent to the origin.
        following = fixture.requests[settled_before + 1 :]
        assert [f"{entry['method']} {entry['path']}" for entry in following] == [
            f"GET {CONVERSATION_PATH}",
            f"GET {MESSAGES_PATH}",
        ]
        assert [entry["body_length"] for entry in following] == [0, 0]
        assert fixture.unscripted == []
        proof_calls = [
            entry
            for entry in fixture.requests
            if entry["method"] == "POST" and "/verification" in entry["path"]
        ]
        assert len(proof_calls) == 2, proof_calls  # the lost code and that one retry
        # Across both processes: one message body, one code body, one bodyless retry.
        assert fixture.count("POST", MESSAGES_PATH) == 1
        assert fixture.count("POST", VERIFICATION_PATH) == 1
        assert fixture.count("GET", MESSAGES_PATH) == 1
    assert read_journal(journal_path)["phase"] == "read"


def test_the_installed_console_restores_echo_after_an_interrupt(
    tmp_path: pathlib.Path,
) -> None:
    journal_path = tmp_path / "attempt.json"
    with LoopbackFixture(script()) as fixture:
        console = PtyConsole(
            "--state", str(journal_path), origin=fixture.origin
        )
        try:
            assert console.echo_enabled() is True
            console.wait_for_stderr("message text: ")
            console.write_line(MESSAGE_TEXT)
            console.wait_for_echo(False)
            assert console.echo_enabled() is False
            console.interrupt()
            code = console.wait(timeout=30.0)
            stderr = console.stderr()
            stdout = console.stdout()
            assert console.echo_enabled() is True, "the terminal must be restored"
        finally:
            console.close()
        saved = read_journal(journal_path)
        assert saved["phase"] == "proof"
        assert saved["h"] == CHALLENGE and saved["s"]
        assert fixture.count("POST", VERIFICATION_PATH) == 0
    assert code != 0
    assert "stopped: interrupted" in stderr
    assert_content_free(stderr, "standard error")
    assert_content_free(stdout, "standard output")


RESTORE_DIAGNOSTIC = (
    "stopped: the terminal could not be restored, so the proof was discarded"
)
UNAVAILABLE_DIAGNOSTIC = (
    "stopped: protected input is not available on this terminal"
)
PROOF_PROMPT = "verification code (not echoed): "

#: A proof the SDK accepts and Python's own ``str.strip`` would call blank:
#: U+0085 NEL is whitespace to Python and not to ECMAScript, so only the SDK's
#: rule can classify this line, and it is submitted verbatim. It is used here
#: instead of an ASCII control unit because a real POSIX line discipline can
#: intercept those before the process ever reads them.
SDK_ONLY_PROOF = "\u0085"


#: The two shipped executables that read one protected proof: the installed
#: console and the packaged example inside the same wheel.
TERMINAL_TARGETS = ("console", "example")


def terminal_target(
    tmp_path: pathlib.Path, *, target: str, fault: str, origin: str
) -> tuple[PtyConsole, pathlib.Path, pathlib.Path]:
    """One fresh interactive start of a shipped executable, behind the launcher.

    Both targets are the real packaged entry points. The console journals the
    attempt under ``--state``; the example keeps its identifiers in memory. The
    test-only launcher in front of either one rebinds ``termios.tcsetattr`` in its
    own process and logs only the events it injected.
    """
    launcher = install_terminal_launcher(tmp_path)
    log_path = tmp_path / f"terminal-{target}.log"
    journal_path = tmp_path / "attempt.json"
    entry: pathlib.Path
    arguments: tuple[str, ...]
    if target == "console":
        entry = console_executable()
        arguments = ("--state", str(journal_path))
    else:
        entry = installed_example()
        arguments = ()
    console = PtyConsole(
        *arguments,
        origin=origin,
        environment=terminal_environment(
            target=entry, log_path=log_path, fault=fault
        ),
        command=(sys.executable, str(launcher)),
    )
    return console, log_path, journal_path


def reach_the_proof_prompt(console: PtyConsole) -> None:
    """Drive one fresh start of either executable up to the protected prompt."""
    console.wait_for_stderr("message text: ")
    console.write_line(MESSAGE_TEXT)
    console.wait_for_stderr(PROOF_PROMPT)


@pytest.mark.parametrize("target", TERMINAL_TARGETS)
@pytest.mark.parametrize("shape", ["interrupt-once", "interrupt-native-once"])
def test_the_installed_terminal_recovers_an_interrupted_restoration(
    tmp_path: pathlib.Path, target: str, shape: str
) -> None:
    """One interrupted restore is retried, so the same read is still submitted.

    The launcher injects both native shapes of one interrupted call: the built-in
    ``InterruptedError`` and the native ``termios.error``, which is not an
    ``OSError`` and keeps its number in ``args[0]``.
    """
    with LoopbackFixture(script()) as fixture:
        console, log_path, journal_path = terminal_target(
            tmp_path, target=target, fault=f"restore:{shape}", origin=fixture.origin
        )
        try:
            before = terminal_attributes(console._slave)
            reach_the_proof_prompt(console)
            console.write_line(VERIFY_CODE)
            code = console.wait(timeout=60.0)
            after = terminal_attributes(console._slave)
        finally:
            console.close()
        stdout, stderr = console.stdout(), console.stderr()
        proof_calls = fixture.count("POST", VERIFICATION_PATH)
        bodies = [
            entry["has_body"]
            for entry in fixture.requests
            if entry["method"] == "POST" and entry["path"] == VERIFICATION_PATH
        ]
        journal = read_journal(journal_path) if target == "console" else None
    assert code == 0, stderr
    assert proof_calls == 1
    assert bodies == [True], "the recovered read submits its code exactly once"
    assert after == before, "the exact settings are restored"
    assert before[3] & termios.ECHO
    events = [
        entry for entry in terminal_events(log_path) if entry["event"] == "setattr"
    ]
    restores = [entry for entry in events if entry["kind"] == "restore"]
    assert [entry["ordinal"] for entry in restores] == [1, 2], restores
    assert restores[0]["action"] == shape
    assert restores[1]["action"] is None
    assert "verification" in stdout
    assert "Traceback" not in stderr
    assert_content_free(stderr, "standard error")
    if journal is not None:
        assert journal["phase"] == "read"


@pytest.mark.parametrize("target", TERMINAL_TARGETS)
def test_the_installed_terminal_discards_a_code_it_cannot_unhide(
    tmp_path: pathlib.Path, target: str
) -> None:
    """A persistent restore failure is exit 1, no proof, and no state change."""
    with LoopbackFixture(script()) as fixture:
        console, log_path, journal_path = terminal_target(
            tmp_path, target=target, fault="restore:fail-always", origin=fixture.origin
        )
        try:
            reach_the_proof_prompt(console)
            journal_before = (
                journal_path.read_bytes() if target == "console" else b""
            )
            console.write_line(VERIFY_CODE)
            code = console.wait(timeout=60.0)
            journal_after = (
                journal_path.read_bytes() if target == "console" else b""
            )
            hidden = echo_enabled(console._slave)
        finally:
            console.close()
        stdout, stderr = console.stdout(), console.stderr()
        proof_calls = fixture.count("POST", VERIFICATION_PATH)
        saved = read_journal(journal_path) if target == "console" else None
    assert code == 1
    assert stderr.count(RESTORE_DIAGNOSTIC) == 1
    assert "Traceback" not in stderr
    assert VERIFY_CODE not in stderr
    assert VERIFY_CODE not in stdout
    assert proof_calls == 0
    assert "verification" not in stdout
    assert hidden is False, "the fault left echo off; only repair was impossible"
    assert journal_after == journal_before, "no journal byte changed"
    if saved is None:
        assert not journal_path.exists(), "the example writes no journal"
    else:
        assert saved["phase"] == "proof" and saved["h"] == CHALLENGE
    attempts = [
        entry
        for entry in terminal_events(log_path)
        if entry["event"] == "setattr" and entry["kind"] == "restore"
    ]
    assert len(attempts) == 2, "the prompt attempt and the teardown repair"
    assert {entry["action"] for entry in attempts} == {"fail-always"}
    assert_content_free(stdout, "standard output")


@pytest.mark.parametrize("target", TERMINAL_TARGETS)
def test_the_installed_terminal_repairs_a_late_restore_and_never_sends(
    tmp_path: pathlib.Path, target: str
) -> None:
    """A late repair restores the terminal, and the discarded code is still out."""
    with LoopbackFixture(script()) as fixture:
        console, log_path, journal_path = terminal_target(
            tmp_path, target=target, fault="restore:fail-once", origin=fixture.origin
        )
        try:
            before = terminal_attributes(console._slave)
            reach_the_proof_prompt(console)
            journal_before = (
                journal_path.read_bytes() if target == "console" else b""
            )
            console.write_line(VERIFY_CODE)
            code = console.wait(timeout=60.0)
            after = terminal_attributes(console._slave)
        finally:
            console.close()
        stdout, stderr = console.stdout(), console.stderr()
        proof_calls = fixture.count("POST", VERIFICATION_PATH)
        assert code == 1
        assert stderr.count(RESTORE_DIAGNOSTIC) == 1
        assert "Traceback" not in stderr
        assert VERIFY_CODE not in stderr and VERIFY_CODE not in stdout
        assert proof_calls == 0
        assert "verification" not in stdout
        assert after == before, "the teardown repair restored the exact settings"
        assert directory_lock_state(journal_path) == "free"
        if target != "console":
            assert not journal_path.exists()
            return
        assert journal_path.read_bytes() == journal_before
        saved_before = read_journal(journal_path)
        # Nothing was asked of the origin while that prompt failed, so the saved
        # pair is untouched and is exactly what the resume has to retry.
        assert saved_before["phase"] == "proof"
        assert saved_before["h"] == CHALLENGE and saved_before["s"]
        # The saved pair is still exactly resumable, and the retry is bodyless.
        fixture.rescript(
            {
                ("GET", CONVERSATION_PATH): [("json", 200, verified_state())],
                ("POST", VERIFICATION_PATH + "/*/submissions/*/retry"): [
                    ("json", 200, {"outcome": "verified"})
                ],
                ("GET", MESSAGES_PATH): [("json", 200, empty_page())],
            }
        )
        resumed = run_console("--resume", str(journal_path), origin=fixture.origin)
        assert resumed.returncode == 0, resumed.stderr
        assert read_journal(journal_path)["phase"] == "read"
        # The resumed attempt retries the exact saved H and S under the full path,
        # once, and that retry carries no code and no entity bytes at all.
        retry = [
            entry
            for entry in fixture.requests
            if entry["method"] == "POST" and entry["path"].endswith("/retry")
        ]
        assert [entry["path"] for entry in retry] == [
            retry_proof_path(saved_before["h"], saved_before["s"])
        ]
        assert retry[0]["has_body"] is False
        assert retry[0]["body_length"] == 0, "the retry carries no code and no bytes"
        assert retry[0]["challenge_id"] is None and retry[0]["submission_id"] is None


@pytest.mark.parametrize(
    ("fault", "expected_code", "expected_proofs"),
    [("", 0, 1), ("restore:fail-always", 1, 0)],
)
def test_the_installed_example_judges_a_proof_by_the_sdk_rule(
    tmp_path: pathlib.Path, fault: str, expected_code: int, expected_proofs: int
) -> None:
    """A line Python's own ``str.strip`` calls blank is still a proof to the SDK.

    ``SDK_ONLY_PROOF`` holds only units ECMAScript does not treat as whitespace,
    so a local ``strip`` test would call it empty: it would then be handed on
    without a confirmed restoration, which is the very code the example must
    never release. Judged by the SDK's rule inside the hidden window instead, a
    working terminal submits that exact line once and an unrepairable one
    withholds it like any other proof.
    """
    with LoopbackFixture(script()) as fixture:
        console, _log_path, journal_path = terminal_target(
            tmp_path, target="example", fault=fault, origin=fixture.origin
        )
        try:
            reach_the_proof_prompt(console)
            console.write_line(SDK_ONLY_PROOF)
            code = console.wait(timeout=60.0)
        finally:
            console.close()
        stdout, stderr = console.stdout(), console.stderr()
        proof_calls = fixture.count("POST", VERIFICATION_PATH)
    assert not journal_path.exists(), "the example writes no journal at all"
    assert code == expected_code, stderr
    assert proof_calls == expected_proofs
    assert SDK_ONLY_PROOF not in stderr and SDK_ONLY_PROOF not in stdout
    assert "Traceback" not in stderr
    if expected_proofs:
        assert "verification" in stdout
    else:
        assert stderr.count(RESTORE_DIAGNOSTIC) == 1
        assert "verification" not in stdout


#: The one bounded sentence a single interrupt prints in place of a traceback.
INTERRUPTED_DIAGNOSTIC = "stopped: interrupted"


def test_the_installed_example_stops_on_one_interrupt_at_the_hidden_prompt() -> None:
    """One SIGINT at a held installed prompt ends the example by itself.

    The packaged example runs as a fresh child process, started directly with no
    fault adapter in front of it. It is given exactly one interrupt and no further
    input, so it has to reach its own restoration and leave: a synchronous
    ``readline`` inside the event loop would still be waiting here, which is why
    both the exit and the elapsed time are asserted. Nothing was typed, so no
    fresh proof and no bodyless retry may reach the origin, the exact settings and
    the original blocking mode are back, and the two prompts plus one bounded
    sentence are the whole of standard error, with no traceback and no raw
    descriptor or system diagnostic.
    """
    with LoopbackFixture(script()) as fixture:
        console = PtyConsole(
            origin=fixture.origin,
            command=(sys.executable, str(installed_example())),
        )
        try:
            assert console.echo_enabled() is True
            before = terminal_attributes(console._slave)
            original_blocking = os.get_blocking(console._slave)
            assert original_blocking is True
            reach_the_proof_prompt(console)
            console.wait_for_echo(False)
            hidden = terminal_attributes(console._slave)
            started = time.monotonic()
            console.interrupt()
            code = console.wait(timeout=5.0)
            elapsed = time.monotonic() - started
            after = terminal_attributes(console._slave)
            blocking_after = os.get_blocking(console._slave)
        finally:
            console.close()
        stdout, stderr = console.stdout(), console.stderr()
        proof_requests = [
            entry
            for entry in fixture.requests
            if entry["method"] == "POST"
            and entry["path"].startswith(VERIFICATION_PATH)
        ]
    assert not (hidden[3] & termios.ECHO), "the interrupted prompt was hidden"
    assert elapsed <= 5.0, "one interrupt must end the prompt, not wait for input"
    assert code == 1, stderr
    assert after == before, "the exact settings are restored"
    assert blocking_after is original_blocking, "the original blocking mode is back"
    assert before[3] & termios.ECHO
    # Both prompts, then the one bounded sentence, and nothing else at all.
    assert stderr == (
        f"message text: {PROOF_PROMPT}{INTERRUPTED_DIAGNOSTIC}\n"
    ), stderr
    assert stdout.startswith("conversation ")
    assert_content_free(stdout, "standard output")
    assert_content_free(stderr, "standard error")
    assert proof_requests == [], "no fresh and no retry proof may be sent"


@pytest.mark.parametrize("target", TERMINAL_TARGETS)
@pytest.mark.parametrize("fault", ["setup:fail-always", "setup:changed-fail-always"])
def test_the_installed_terminal_never_reads_after_a_setup_failure(
    tmp_path: pathlib.Path, target: str, fault: str
) -> None:
    """A failed hide exits 1 with the fixed diagnostic and leaves the line queued.

    The second fault applies the real call and then reports a failure, so the
    attributes really did change: only the bounded repair can put them back.
    """
    with LoopbackFixture(script()) as fixture:
        console, log_path, journal_path = terminal_target(
            tmp_path, target=target, fault=fault, origin=fixture.origin
        )
        try:
            before = terminal_attributes(console._slave)
            console.wait_for_stderr("message text: ")
            console.write_line(MESSAGE_TEXT)
            # The proof line is offered only once the message is on its way, and
            # the failed hide means the protected read never begins.
            console.wait_for_stdout("receipt ")
            console.write_line(VERIFY_CODE)
            code = console.wait(timeout=60.0)
            still_queued = queued_input(console._slave, timeout=1.0)
            after = terminal_attributes(console._slave)
        finally:
            console.close()
        stderr = console.stderr()
        stdout = console.stdout()
        proof_calls = fixture.count("POST", VERIFICATION_PATH)
        events = terminal_events(log_path)
    assert code == 1, stderr
    # This fresh start already printed the message prompt, which ends without a
    # newline, so the fixed diagnostic follows it on that same line and ends with
    # its own single newline: nothing else reached standard error.
    assert stderr == f"message text: {UNAVAILABLE_DIAGNOSTIC}\n", stderr
    assert PROOF_PROMPT not in stderr
    assert "Traceback" not in stderr
    assert proof_calls == 0
    assert after == before, "the failed setup was put back"
    assert still_queued.startswith(VERIFY_CODE.encode("utf-8")), still_queued
    hides = [
        entry
        for entry in events
        if entry["event"] == "setattr" and entry["kind"] == "setup"
    ]
    assert [entry["action"] for entry in hides] == [fault.partition(":")[2]]
    restores = [
        entry
        for entry in events
        if entry["event"] == "setattr" and entry["kind"] == "restore"
    ]
    # The confirmation inside the prompt path, or the teardown repair, put back the
    # exact saved settings; the fault is never blamed for a read that never began.
    assert len(restores) >= 1, events
    assert_content_free(stdout, "standard output")


def test_the_console_executable_is_the_installed_one() -> None:
    executable = console_executable()
    assert executable.is_file()
    assert executable.is_absolute()
    assert os.access(executable, os.X_OK)
    beside_python = {
        scripts_directory().resolve(),
        pathlib.Path(sys.executable).parent.resolve(),
    }
    assert executable.parent in beside_python


@pytest.mark.real_deadline
def test_the_real_sixty_second_budget_ends_a_held_proof_prompt(
    tmp_path: pathlib.Path,
) -> None:
    """One real terminal process reaches the protected prompt and expires."""
    journal_path = tmp_path / "attempt.json"
    with LoopbackFixture(script()) as fixture:
        console = PtyConsole("--state", str(journal_path), origin=fixture.origin)
        try:
            assert console.echo_enabled() is True
            console.wait_for_stderr("message text: ")
            console.write_line(MESSAGE_TEXT)
            console.wait_for_stderr("verification code (not echoed): ")
            console.wait_for_echo(False)
            assert console.echo_enabled() is False
            started = time.monotonic()
            code = console.wait(timeout=150.0)
            elapsed = time.monotonic() - started
            assert console.echo_enabled() is True, "the terminal must be restored"
            stdout = console.stdout()
            stderr = console.stderr()
            assert fixture.count("POST", VERIFICATION_PATH) == 0
        finally:
            console.close()
    assert code == 75
    assert "status paused" in stdout
    assert "invocation budget expired" in stderr
    assert elapsed <= 110.0
    saved = read_journal(journal_path)
    assert saved["phase"] == "proof"
    assert saved["h"] == CHALLENGE
    assert UUID_V4.fullmatch(saved["s"]) is not None
    assert_content_free(stderr, "standard error")
    assert_content_free(stdout, "standard output")
    assert_content_free(journal_path.read_text(encoding="utf-8"), "the journal")


# ------------------------------------------------------- installed documentation


def test_the_shipped_example_reports_recovery_without_replaying_input() -> None:
    from importlib import resources

    source = (
        resources.files("teekirol_conversations")
        .joinpath("examples/support_conversation.py")
        .read_text(encoding="utf-8")
    )
    assert compile(source, "support_conversation.py", "exec") is not None
    assert "async with ConversationsClient(" in source
    assert "sys.stdin" in source
    assert "retry_message(" in source
    assert "retry_verification(" in source
    # The proof prompt is protected for real, with no clear-text fallback, and
    # both fixed diagnostics come from the private helper the console shares.
    assert "termios" in source
    assert "verification code (not echoed)" in source
    assert "from teekirol_conversations._terminal import" in source
    assert "ProtectedTerminal" in source
    assert "UNAVAILABLE_MESSAGE" in source
    assert "RESTORE_FAILED_MESSAGE" in source
    assert "termios.tcsetattr" not in source
    # One interrupt ends the example with a fixed sentence instead of a traceback.
    assert "stopped: interrupted" in source
    # A durable receipt is followed by a bounded poll, not one final read.
    assert "for attempt in range(POLL_ATTEMPTS)" in source
    # The ambiguous steps point at the installed journaled quickstart.
    assert "teekirol-conversations-quickstart --resume" in source
    assert "request_handoff(" not in source
    assert "arrives with" not in source


def test_the_shipped_readme_documents_the_closed_command() -> None:
    from importlib import resources

    text = (
        resources.files("teekirol_conversations")
        .joinpath("README.md")
        .read_text(encoding="utf-8")
    )
    for fragment in (
        "--state",
        "--resume",
        "--help",
        "TEEKIROL_URL",
        "| `0` |",
        "| `2` |",
        "| `75` |",
        "| `1` |",
        "retry_message",
        "retry_verification",
        "commit_unknown",
        "under the attempt lock",
        "request_handoff",
        # One attempt file inside a private 0700 directory, not a directory path.
        "install -d -m 700",
        "support-attempt/attempt.json",
        # Echo protection is scoped to the proof and to piped input.
        "only the proof prompt has echo disabled",
        # One runtime inventory and one runtime closure in the install example.
        "locks/wheels-py312-runtime.sha256",
        "locks/runtime.lock",
        # The installed wheel layout is described apart from the sdist source layout.
        "The sdist is a source layout instead",
        "console script",
    ):
        assert fragment in text, fragment


# -------------------------------------------------------------- the 60s subprocess helper


def test_console_process_reports_a_bounded_exit(tmp_path: pathlib.Path) -> None:
    """The ordinary process helper returns exit, output and a resumable journal."""
    journal_path = tmp_path / "attempt.json"
    with LoopbackFixture({("POST", START_PATH): [("drop",)]}) as fixture:
        with ConsoleProcess("--state", str(journal_path), origin=fixture.origin) as process:
            code, stdout, stderr = process.wait_output(timeout=30.0)
    assert code == 75
    assert "status commit-unknown" in stdout
    assert_content_free(stdout + stderr, "the console output")
