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
    create_start_body,
    echo_enabled,
    echo_receipt,
    empty_page,
    journal_mode,
    journal_record,
    page_body,
    pipe_lines,
    read_journal,
    receipt_body,
    retry_message_path,
    retry_proof_path,
    run_console,
    scripts_directory,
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
    monkeypatch.setattr(cli, "termios", None)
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
        retry = fixture.requests[settled_before]
        assert f"POST {retry['path']}" == (
            f"POST {retry_proof_path(saved['h'], saved['s'])}"
        )
        assert retry["has_body"] is False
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
    # The proof prompt is protected for real, with no clear-text fallback.
    assert "termios" in source
    assert "verification code (not echoed)" in source
    assert "protected input is not available" in source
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
