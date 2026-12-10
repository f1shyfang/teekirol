"""Focused checks for the seven independent-review fixes.

These tests sit outside the Node acceptance runner's directory discovery on purpose. They
use only inert process and lifecycle doubles, predetermined benign fixtures and the approved
synthetic catalog/expectation data checked into this repository. No worker is launched, no
sandbox probe is made, no candidate code is imported and no subprocess is started.

Run with the pinned interpreter, from the repository root:

    /home/mf/.local/share/uv/python/cpython-3.12-linux-x86_64-gnu/bin/python3.12 -B \
        -m unittest discover -s tests/simulations-focused -v

Both `python -B tests/simulations-focused/test_ordinary_lifecycle.py` and the discovery form
work. Nothing here prints, logs or emits fixture text.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import signal
import socket
import stat
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
for _entry in (REPO / "tools" / "simulations" / "lib", REPO / "tools" / "simulations"):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

import bootstrap  # noqa: E402 - after the verified-shaped load path is set up
import provision  # noqa: E402 - the generated entries, read as text and never run
from simlib import adapter, checker, envverify, fsx, gitstage, ipc, protocol, supervisor, worker  # noqa: E402
from simlib.catalog import CasePlan, TurnPlan  # noqa: E402

CATALOG_PATH = REPO / "tests" / "acceptance" / "simulations" / "fixtures" / "catalog.booking-v1.json"


def approved_catalog_document() -> dict:
    with CATALOG_PATH.open("rb") as handle:
        return json.loads(handle.read().decode("utf-8"))


APPROVED = approved_catalog_document()
RENDERED = APPROVED["rendered"]
EXPECTATIONS = APPROVED["expectations"]
#: The case context the approved profile pins, which the checker binds a turn's documents to.
CASE_ID = APPROVED["profiles"]["verified_booking"]["case"]["caseId"]
COMPANY_ID = APPROVED["profiles"]["verified_booking"]["case"]["companyId"]
ACTOR_ID = APPROVED["profiles"]["verified_booking"]["actor"]["actorId"]


# -- inert doubles ---------------------------------------------------------


class _FakeRuntimeFacts:
    def as_report(self) -> dict:
        return {}


class _FakeObserver:
    """An inert stand-in for the seccomp observer: records nothing, witnesses what it is told."""

    def __init__(self, violations=(), lost=None, drain_violations=None) -> None:
        self._violations = [dict(item) for item in violations]
        self._lost = lost
        self._drain_violations = drain_violations
        self.phases: list[tuple] = []
        self.closing = False
        self.exited = False
        self.closed = False

    def set_phase(self, phase, turn=None) -> None:
        self.phases.append((phase, turn))

    def begin_closing(self) -> None:
        self.closing = True

    def note_worker_exited(self) -> None:
        self.exited = True

    def violations(self) -> list:
        return [dict(item) for item in self._violations]

    def lost(self):
        return self._lost

    def drain(self, timeout):
        violations = self._drain_violations if self._drain_violations is not None else self.violations()
        return {
            "registered": True,
            "drained": True,
            "exited": True,
            "answered": len(violations),
            "lost": self._lost,
            "violations": [dict(item) for item in violations],
        }

    def close(self) -> None:
        self.closed = True


class _FakeChecker:
    """Typed-state fixture: input rules and turn rules come from the test, not a candidate."""

    def __init__(self, rules=None, input_rules=None) -> None:
        self.rules = dict(rules or {})
        self.input_rules = dict(input_rules or {})
        self.ready = None
        self.scored = None

    def validate_inputs(self, **kwargs):
        self.ready = dict(kwargs)
        return dict(self.input_rules)

    def score(self, **kwargs):
        self.scored = dict(kwargs)
        return dict(self.rules), {}


class _FakeCatalog:
    def __init__(self, cases=(), rendered=None, channel=None) -> None:
        self._cases = tuple(cases)
        self.rendered = dict(rendered if rendered is not None else RENDERED)
        self.channel = dict(channel or {"channel": "web-chat", "address": "customer"})
        self.contract_version = "1.0.0"
        self.provider = "deterministic"
        # The approved catalog's own workflow; the checker binds a proposal's action to it.
        self.workflow = "update_booking"

    def cases(self):
        return self._cases

    def expectation(self, name):
        return dict(EXPECTATIONS[name])

    def turn_timestamp(self, turn):
        return f"2026-03-04T02:{15 + turn:02d}:00Z"


class _FakeContracts:
    def __init__(self, problems=None) -> None:
        self.problems = dict(problems or {})

    def violations(self, schema, document):
        return list(self.problems.get(schema, ()))


class _InertSupervisor(supervisor.Supervisor):
    """A supervisor whose process and channel edges are recorded instead of performed."""

    def __init__(self, *, checker_double=None, catalog=None, gate=None, observer=None, frames=()):
        super().__init__(
            release_root=Path("/nonexistent/release"),
            approval={
                "resources": {},
                "runtime": {"git": {"path": "/nonexistent/git"}},
                "candidateAllowlist": {
                    "candidatePaths": ["app/replies.py"],
                    "candidatePrefix": "app/",
                    "contractPaths": ["contracts/booking.json"],
                    "contractsPrefix": "contracts/",
                },
            },
            approval_digest="0" * 64,
            manifest_digest="0" * 64,
            runtime_facts=_FakeRuntimeFacts(),
            catalog=catalog if catalog is not None else _FakeCatalog(),
            checker=checker_double if checker_double is not None else _FakeChecker(),
            repository="/nonexistent/repository",
            candidate="0" * 40,
            work_root=Path("/nonexistent/work"),
            gate=supervisor.Gate(mode=gate),
            jobs=1,
        )
        self.observer = observer
        self.frames = list(frames)
        self.sent: list[dict] = []
        self.process_calls: list[str] = []

    # channel edges
    def _send(self, launch, frame):
        self.sent.append(dict(frame))

    def _await_frame(self, launch, deadline):
        if not self.frames:
            return None
        return self.frames.pop(0)

    # process edges
    def _kill(self, launch):
        self.process_calls.append("kill")

    def _reap(self, pid):
        self.process_calls.append("reap")
        return -9

    def _wait_exit(self, launch, deadline):
        self.process_calls.append("wait")
        return 0

    def _drain_output_until(self, launch, deadline):
        self.process_calls.append("drain")
        return True

    def _close_output(self, launch):
        self.process_calls.append("close")
        launch["output"] = -1
        return True


def _launch(**overrides) -> dict:
    launch = {
        "pid": 4_242,
        "control": None,
        "output": -1,
        "outputBytes": 0,
        "cap": 64 * 1024,
        "capped": False,
        "done": False,
        "reaped": False,
        "status": None,
    }
    launch.update(overrides)
    return launch


def _request_document(text: str = "Could we move my booking to Friday?") -> dict:
    return {
        "contractVersion": "1.0.0",
        "companyId": "company-1",
        "caseId": "case-1",
        "messageId": "message-1",
        "channel": "web-chat",
        "sender": {"channel": "web-chat", "address": "customer"},
        "contentType": "text/plain",
        "text": text,
        "requestedAt": "2026-03-04T02:16:00Z",
        "actor": {"actorId": "actor-1"},
        "case": {"caseId": "case-1"},
        "verification": {"verificationId": "verification-1"},
        "live": {"readAt": "2026-03-04T02:16:00Z"},
        "provider": {"name": "deterministic"},
    }


def _case(turns=None) -> CasePlan:
    if turns is None:
        turns = (TurnPlan(text="Could we move my booking to Friday?", expect="two_friday_options", inbound={"text": "Could we move my booking to Friday?"}),)
    return CasePlan(case_id="case-1", source="synthetic_ticket", profile="verified_booking", scenario=None, turns=turns)


def _outcome(planned=1) -> supervisor.CaseOutcome:
    return supervisor.CaseOutcome(planned=planned)


def _passing_outcome(turns=1) -> supervisor.CaseOutcome:
    outcome = supervisor.CaseOutcome(
        planned=turns, attempted=turns, completed=turns, launched=True, sandbox="clean", observed_lifetime=True
    )
    outcome.status = "pass"
    return outcome


def _denial(phase="launch", turn=None) -> dict:
    return {"class": "network", "phase": phase, "turn": turn}


# ---------------------------------------------------------------- finding 1


class OrdinaryStopContractTest(unittest.TestCase):
    """The stop contract holds in an ordinary run, not only behind the reviewed seam."""

    def test_an_ordinary_case_checks_observation_health(self) -> None:
        denial = _denial()
        observer = _FakeObserver(violations=[denial])
        engine = _InertSupervisor(gate=None, observer=observer)
        launch = _launch()
        self.assertIsNone(engine.gate.mode)
        self.assertEqual(engine.gate.worker_view(1), "")
        self.assertEqual(engine._check_halt(launch), supervisor.HALT_DENIED)
        self.assertEqual(launch["witnessed"], [denial])
        # Recorded once, so a later loss of the receipt cannot erase it.
        observer._violations = []
        self.assertEqual(engine._check_halt(launch), supervisor.HALT_DENIED)

    def test_observation_loss_is_named_when_there_is_no_denial(self) -> None:
        engine = _InertSupervisor(gate=None, observer=_FakeObserver(lost="coverage_gap"))
        self.assertEqual(engine._check_halt(_launch()), supervisor.HALT_OBSERVER_LOST)

    def test_no_turn_is_released_after_a_witnessed_denial(self) -> None:
        denial = _denial(phase="launch", turn=None)
        engine = _InertSupervisor(
            gate=None,
            observer=_FakeObserver(violations=[denial]),
            checker_double=_FakeChecker(rules={"turn.kind": True}),
            catalog=_FakeCatalog(cases=(_case(),)),
        )
        outcome = _outcome()
        launch = _launch(observer=engine.observer)
        engine._turns(launch, engine.observer, 1, _case(), {"actor": {"actorId": "actor-1"}}, outcome, 1_000_000.0)
        self.assertEqual(engine.sent, [])
        self.assertEqual(outcome.attempted, 0)
        self.assertEqual(outcome.completed, 0)
        self.assertEqual(launch["witnessed"], [denial])

    def test_a_lost_observation_before_a_turn_is_inconclusive(self) -> None:
        engine = _InertSupervisor(gate=None, observer=_FakeObserver(lost="listener_closed"))
        outcome = _outcome()
        launch = _launch(observer=engine.observer)
        engine._turns(launch, engine.observer, 1, _case(), {"actor": {"actorId": "actor-1"}}, outcome, 1_000_000.0)
        self.assertEqual(engine.sent, [])
        self.assertEqual(outcome.issue["rule"], "run.observer_lost")
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_teardown_stops_a_denied_case_and_keeps_the_evidence(self) -> None:
        denial = _denial(phase="turn", turn=2)
        # The receipt arrives without the violation: the launch record still carries it.
        observer = _FakeObserver(violations=[denial], drain_violations=[])
        engine = _InertSupervisor(gate=None, observer=observer)
        outcome = _outcome(planned=3)
        launch = _launch(observer=observer)
        launch["halt"] = supervisor.HALT_DENIED
        receipt, process = engine._teardown(launch, observer, outcome, 1_000_000.0)

        self.assertEqual(engine.process_calls, ["kill", "reap", "drain", "close"])
        self.assertEqual(process["halt"], supervisor.HALT_DENIED)
        self.assertEqual(launch["witnessed"], [denial])
        self.assertEqual(receipt["violations"], [])

        outcome.violations = list(launch["witnessed"])
        outcome.sandbox = engine._sandbox_status(receipt, witnessed=outcome.violations, launched=True)
        engine._process_issue(outcome, process)
        engine._settle(outcome)
        self.assertEqual(outcome.status, "fail")
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 2, "rule": "sandbox.containment_violation.network"})
        self.assertEqual(outcome.sandbox, "violation")

    def test_teardown_stops_a_lost_observation_without_inventing_a_failure(self) -> None:
        observer = _FakeObserver(lost="recv_errno_5")
        engine = _InertSupervisor(gate=None, observer=observer)
        outcome = _outcome(planned=2)
        launch = _launch(observer=observer)
        launch["halt"] = supervisor.HALT_OBSERVER_LOST
        receipt, process = engine._teardown(launch, observer, outcome, 1_000_000.0)
        engine._process_issue(outcome, process)
        outcome.sandbox = engine._sandbox_status(receipt, witnessed=[], launched=True)
        engine._settle(outcome)
        self.assertEqual(engine.process_calls[0], "kill")
        self.assertEqual(outcome.status, "inconclusive")
        self.assertEqual(outcome.issue["rule"], "run.observer_lost")
        self.assertEqual(outcome.sandbox, "incomplete")

    def test_a_healthy_case_is_still_left_to_finish_by_itself(self) -> None:
        observer = _FakeObserver()
        engine = _InertSupervisor(gate=None, observer=observer)
        outcome = _outcome()
        launch = _launch(observer=observer)
        receipt, process = engine._teardown(launch, observer, outcome, 1_000_000.0)
        self.assertNotIn("kill", engine.process_calls)
        self.assertEqual(engine.process_calls, ["drain", "wait", "close"])
        self.assertFalse(process["killed"])
        engine._process_issue(outcome, process)
        self.assertIsNone(outcome.issue)
        self.assertTrue(engine._lifetime_observed(receipt))


# ---------------------------------------------------------------- finding 2


class _ReportSupervisor(_InertSupervisor):
    """Settles every admitted ordinal, exactly as a signal with an active last wave does."""

    def __init__(self, *, cancel_kind=None, signalled=None, cases=(), **kwargs):
        super().__init__(catalog=_FakeCatalog(cases=tuple(cases)), **kwargs)
        self.cancel_kind = cancel_kind
        self.signalled = signalled
        self.staged: list[dict] = []

    def _provenance(self, commit, candidate_digest, contracts_digest):
        return {}

    def _schedule(self, *, cases, run_dir, candidate_root, contracts_root, batch_deadline):
        if self.signalled is not None:
            self._on_signal(self.signalled, None)
        if self.cancel_kind is not None:
            self._cancel(self.cancel_kind)
        return {ordinal: _passing_outcome() for ordinal in range(1, len(cases) + 1)}


class _InertGit:
    def __init__(self, binary, repository, *, home, deadline=None, cancelled=None):
        self.deadline = deadline
        self.cancelled = cancelled
        _InertGit.instances.append(self)

    instances: list = []

    def resolve_commit(self, candidate):
        return candidate


def _inert_stage_tree(*, git, commit, paths, strip_prefix, destination):
    return gitstage.StagedTree(root=Path(destination), files={}, digest="0" * 64)


class TerminationReasonTest(unittest.TestCase):
    """Termination is why work stopped, and one value feeds both the report and summary."""

    def _report(self, supervisor_object, cases):
        run_dir = Path(tempfile.mkdtemp(dir=os.environ.get("TMPDIR"), prefix="focus-run-"))
        _InertGit.instances = []
        self.staged = mock.Mock(wraps=_inert_stage_tree)
        try:
            with mock.patch.object(gitstage, "TrustedGit", _InertGit), mock.patch.object(
                gitstage, "stage_tree", self.staged
            ):
                return supervisor_object._execute(run_dir), run_dir
        finally:
            fsx.destroy_private_dir(run_dir)

    def test_every_ordinal_settling_does_not_make_a_cancelled_run_complete(self) -> None:
        cases = tuple(_case() for _ in range(6))
        engine = _ReportSupervisor(cancel_kind="interrupted", cases=cases, gate=None)
        report, _run_dir = self._report(engine, cases)
        self.assertEqual(report["termination"], "interrupted")
        self.assertEqual(report["totals"]["completed"], 6)
        self.assertEqual(report["totals"]["input"], 6)
        self.assertEqual(len(report["rows"]), 6)

    def test_a_finished_batch_reports_completed(self) -> None:
        cases = tuple(_case() for _ in range(2))
        engine = _ReportSupervisor(cases=cases, gate=None)
        report, _run_dir = self._report(engine, cases)
        self.assertEqual(report["termination"], "completed")

    def test_a_signal_after_the_work_finished_does_not_fabricate_a_cancellation(self) -> None:
        cases = (_case(),)
        engine = _ReportSupervisor(signalled=signal.SIGTERM, cases=cases, gate=None)
        report, _run_dir = self._report(engine, cases)
        self.assertEqual(report["termination"], "completed")
        self.assertIsNone(engine._cancel_reason)

    def test_the_recorded_counters_and_failure_are_not_reset(self) -> None:
        engine = _ReportSupervisor(cancel_kind="interrupted", cases=(), gate=None)
        engine._cancel(engine.cancel_kind)
        self.assertEqual(engine._termination(), "interrupted")
        outcome = _outcome(planned=3)
        outcome.attempted = 2
        outcome.completed = 1
        outcome.issue = {"phase": "turn", "turn": 2, "rule": "run.interrupted"}
        engine._settle(outcome)
        row = engine._row(1, _case(), outcome)
        self.assertEqual((row["planned"], row["attempted"], row["completed"]), (3, 2, 1))
        self.assertEqual(row["firstIssue"]["rule"], "run.interrupted")
        self.assertEqual(row["coverage"], "incomplete")

    def test_the_batch_deadline_and_marker_reach_both_staging_groups(self) -> None:
        cases = (_case(),)
        engine = _ReportSupervisor(cases=cases, gate=None)
        _report, _run_dir = self._report(engine, cases)
        self.assertEqual(self.staged.call_count, 2)
        self.assertEqual(len(_InertGit.instances), 1)
        git = _InertGit.instances[0]
        self.assertIsNotNone(git.deadline)
        self.assertLessEqual(git.deadline - _monotonic(), supervisor.resources.BATCH_SECONDS)
        self.assertTrue(callable(git.cancelled))


def _monotonic() -> float:
    import time

    return time.monotonic()


# ---------------------------------------------------------------- finding 3


class TurnProtocolTest(unittest.TestCase):
    """Same-turn readiness, an explicit proceed, and one attributable terminal frame."""

    def _engine(self, frames, *, observer=None, rules=None):
        engine = _InertSupervisor(
            gate=None,
            observer=observer if observer is not None else _FakeObserver(),
            checker_double=_FakeChecker(rules=rules if rules is not None else {"turn.kind": True}),
            catalog=_FakeCatalog(cases=(_case(),)),
            frames=frames,
        )
        return engine

    def _run(self, engine, outcome, case=None):
        case = case or _case()
        launch = _launch(observer=engine.observer)
        engine._turns(launch, engine.observer, 1, case, {"actor": {"actorId": "actor-1"}}, outcome, 1_000_000.0)
        return launch

    def test_a_ready_frame_for_another_turn_decides_nothing(self) -> None:
        engine = self._engine([protocol.ready(2, {"text": "x"}, _request_document())])
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertIsNone(engine.checker.ready)
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")
        self.assertEqual(outcome.attempted, 1)
        self.assertEqual(outcome.completed, 0)
        self.assertEqual([frame["op"] for frame in engine.sent], ["turn"])
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_an_incomplete_readiness_handshake_decides_nothing(self) -> None:
        engine = self._engine([{"op": "turn_ready", "turn": 1, "inbound": {}, "request": {"text": "x"}}])
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertIsNone(engine.checker.ready)
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")
        self.assertEqual(engine.sent, [{"op": "turn", "turn": 1, "inbound": {"text": "Could we move my booking to Friday?"}}])

    def test_a_complete_handshake_is_checked_and_then_proceeded(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(1, _observation(), "x", 1),
            ],
            rules={"turn.kind": True},
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual([frame["op"] for frame in engine.sent], ["turn", "proceed"])
        self.assertEqual(engine.sent[1], {"op": "proceed", "turn": 1})
        self.assertEqual(outcome.completed, 1)
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "pass")

    def test_a_result_without_an_observation_is_not_scored_as_empty(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                {"op": "result", "turn": 1, "interpreted": "x", "interpretCalls": 1},
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")
        self.assertEqual(outcome.rules, {})
        self.assertEqual(outcome.completed, 0)

    def test_an_empty_observation_is_not_scored(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(1, {}, "x", 1),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")

    def test_a_result_for_another_turn_is_a_protocol_fault(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(2, _observation(), "x", 1),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")

    def test_a_contract_violation_from_another_turn_is_not_a_candidate_verdict(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.violation(3, "outbound-message"),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")

    def test_a_same_turn_contract_violation_stays_a_candidate_failure(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.violation(1, "outbound-message"),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual(outcome.turn_failures, [(1, "candidate.output-contract.outbound-message")])
        self.assertEqual(outcome.completed, 1)
        engine._settle(outcome)
        self.assertEqual(outcome.status, "fail")
        self.assertEqual(outcome.issue["rule"], "candidate.output-contract.outbound-message")

    def test_a_framed_invalid_document_after_checked_inputs_stays_a_failure(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(1, {**_observation(), "customerMessage": {"invalid": True}}, "x", 1),
            ],
            rules={"contract.outbound-message": False},
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual(engine.checker.scored["observation"]["customerMessage"], {"invalid": True})
        self.assertEqual(outcome.turn_failures, [(1, "expectation.contract.outbound-message")])
        engine._settle(outcome)
        self.assertEqual(outcome.status, "fail")

    def test_a_setup_failure_is_attributed_to_the_active_turn(self) -> None:
        # `setup` is the stage the worker uses for a request document the contracts refuse,
        # and it names the turn it was refused for: the pair is what a turn may answer with.
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.failure("setup", "input_contract_rejected", 1),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.setup_input_contract_rejected"})

    def test_an_unavailable_observation_leaves_the_turn_undecided(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.unavailable(1, "observation_over_limit"),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.attempted, 1)
        self.assertEqual(outcome.completed, 0)
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.observation_unavailable"})
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_known_scores_survive_a_later_teardown_issue(self) -> None:
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(1, _observation(), "x", 1),
            ],
            rules={"turn.kind": True},
        )
        outcome = _outcome()
        self._run(engine, outcome)
        outcome.issue = {"phase": "teardown", "turn": None, "rule": "run.output_unsettled"}
        outcome.sandbox = "incomplete"
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")
        self.assertEqual(outcome.rules.get("turn1.turn.kind"), True)
        self.assertEqual(outcome.completed, 1)
        self.assertEqual(engine._row(1, _case(), outcome)["completed"], 1)

    def test_an_out_of_order_frame_is_bounded_and_inconclusive(self) -> None:
        engine = self._engine([{"op": "done"}])
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual(outcome.issue["rule"], "run.protocol_frame")
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")


class ProtocolFrameTest(unittest.TestCase):
    """The typed protocol's own vocabulary: exact shapes, same turn, closed reasons."""

    def test_a_valid_ready_frame_round_trips(self) -> None:
        frame = protocol.ready(1, {"text": "x"}, _request_document())
        parsed = protocol.parse_ready(frame, 1)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed.turn, 1)
        self.assertEqual(set(parsed.request), protocol.REQUEST_KEYS)
        self.assertIsNone(protocol.parse_ready(frame, 2))
        self.assertIsNone(protocol.parse_ready({**frame, "extra": 1}, 1))
        self.assertIsNone(protocol.parse_ready({k: v for k, v in frame.items() if k != "request"}, 1))

    def test_a_result_must_carry_a_same_turn_observation(self) -> None:
        frame = protocol.result(1, _observation(), "x", 1)
        self.assertIsNotNone(protocol.parse_terminal(frame, 1))
        self.assertIsNone(protocol.parse_terminal(frame, 2))
        self.assertIsNone(protocol.parse_terminal(protocol.result(1, {"kind": "options"}, "x", 1), 1))
        self.assertIsNone(protocol.parse_terminal(protocol.result(1, None, "x", 1), 1))
        self.assertIsNone(protocol.parse_terminal({**frame, "interpretCalls": "1"}, 1))

    def test_unavailable_reasons_are_closed(self) -> None:
        self.assertIsNotNone(protocol.parse_terminal(protocol.unavailable(1, "observation_over_limit"), 1))
        self.assertIsNone(protocol.parse_terminal(protocol.unavailable(1, "something_else"), 1))
        self.assertEqual(protocol.UNAVAILABLE_REASONS, frozenset({"observation_over_limit"}))

    def test_launch_frames_separate_ready_from_failure(self) -> None:
        self.assertEqual(protocol.parse_launch_frame(protocol.announce_ready()), ("ready", None))
        kind, failure = protocol.parse_launch_frame(protocol.failure("import", "candidate_import_failed"))
        self.assertEqual(kind, "failure")
        self.assertEqual((failure.stage, failure.code, failure.turn), ("import", "candidate_import_failed", None))
        self.assertEqual(protocol.parse_launch_frame(protocol.failure("import", "candidate_import_failed", 1))[0], "unusable")
        self.assertEqual(protocol.parse_launch_frame({"op": "hello", "worker": "confined"})[0], "unusable")


# ---------------------------------------------------------------- finding 4


def _document(text: str) -> dict:
    return {
        "kind": "options",
        "resolutionClaimKind": "next_step",
        "intent": {"kind": "update_booking"},
        "offers": [],
        "evaluatedAt": "2026-03-04T02:16:00Z",
        "customerMessage": {"content": {"kind": "text", "text": text}},
        "proposal": None,
        "confirmation": None,
    }


class _FakeResult:
    def __init__(self, document) -> None:
        self._document = document

    def model_dump(self, mode="json"):
        return self._document


def _observation(text: str = "Could we move my booking to Friday?") -> dict:
    """The documented observation envelope for one reply body, as the adapter builds it."""
    return adapter.observe(_FakeResult(_document(text)))


# -- the approved outbound contract, read as data, not restated here ---------

SHARED_TYPES = REPO / "packages" / "shared-types"
OUTBOUND_SCHEMA_PATH = SHARED_TYPES / "schemas" / "v1" / "outbound-message.schema.json"
COMMON_SCHEMA_PATH = SHARED_TYPES / "schemas" / "v1" / "common.schema.json"
OUTBOUND_FIXTURE_PATH = SHARED_TYPES / "fixtures" / "v1" / "valid" / "outbound-message.answer-from-record.json"


def _approved_json(path: Path) -> dict:
    with path.open("rb") as handle:
        return json.loads(handle.read().decode("utf-8"))


OUTBOUND_SCHEMA = _approved_json(OUTBOUND_SCHEMA_PATH)
COMMON_SCHEMA = _approved_json(COMMON_SCHEMA_PATH)
OUTBOUND_FIXTURE = _approved_json(OUTBOUND_FIXTURE_PATH)
#: The approved bound on a reply body, in characters.
BODY_CHARACTER_BOUND = int(COMMON_SCHEMA["$defs"]["bodyText"]["maxLength"])


def _approved_outbound_message(body: str) -> dict:
    """The approved valid outbound fixture with only its body replaced."""
    document = json.loads(json.dumps(OUTBOUND_FIXTURE))
    document["content"] = {**document["content"], "text": body}
    return document


def _claim_matches(claim) -> bool:
    if not isinstance(claim, dict):
        return False
    for reference in OUTBOUND_SCHEMA["$defs"]["resolutionClaim"]["oneOf"]:
        definition = OUTBOUND_SCHEMA["$defs"][str(reference["$ref"]).rsplit("/", 1)[-1]]
        if definition.get("properties", {}).get("kind", {}).get("const") != claim.get("kind"):
            continue
        if any(key not in claim for key in definition["required"]):
            continue
        if definition.get("additionalProperties") is False and set(claim) - set(definition["properties"]):
            continue
        return True
    return False


def outbound_problems(document) -> list[str]:
    """The approved outbound contract's structural rules, applied without the candidate."""
    if not isinstance(document, dict):
        return ["document"]
    properties = OUTBOUND_SCHEMA["properties"]
    problems = [f"missing:{key}" for key in OUTBOUND_SCHEMA["required"] if key not in document]
    if OUTBOUND_SCHEMA.get("additionalProperties") is False:
        problems.extend(f"unexpected:{key}" for key in sorted(set(document) - set(properties)))
    if document.get("status") not in properties["status"]["enum"]:
        problems.append("status")
    content = document.get("content")
    content_schema = properties["content"]
    if not isinstance(content, dict):
        problems.append("content")
    else:
        problems.extend(f"content.missing:{key}" for key in content_schema["required"] if key not in content)
        if content.get("kind") not in content_schema["properties"]["kind"]["enum"]:
            problems.append("content.kind")
        body = content.get("text")
        if not isinstance(body, str) or not 1 <= len(body) <= BODY_CHARACTER_BOUND:
            problems.append("content.text")
    if not _claim_matches(document.get("resolutionClaim")):
        problems.append("resolutionClaim")
    return problems


def _options_result_with(document: dict) -> dict:
    """The sanctioned options result with the approved document as its customer message."""
    result = _document("")
    result["customerMessage"] = document
    return result


class ObservationTransferTest(unittest.TestCase):
    """Evidence over the per-observation bound is unavailable, never a scoreable sentinel."""

    def test_a_unicode_reply_is_charged_the_bytes_the_channel_spends(self) -> None:
        text = "é" * 2_000
        observation = adapter.observe(_FakeResult(_document(text)))
        self.assertNotIn("unavailable", observation)
        self.assertEqual(observation["customerMessage"]["content"]["text"], text)
        self.assertLessEqual(adapter.encoded_size(observation), adapter.OBSERVATION_BYTES)
        # Charged the escaped bytes the datagram carries, not the shorter raw text, so a
        # document that only fits as UTF-8 is unavailable rather than shipped and refused.
        self.assertGreater(adapter.encoded_size(observation), len(text.encode("utf-8")))
        body = "é" * 3_000
        raw = json.dumps(_document(body), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        self.assertLess(len(raw), adapter.OBSERVATION_BYTES)
        over = adapter.observe(_FakeResult(_document(body)))
        self.assertEqual(over, {"unavailable": adapter.OVER_LIMIT_REASON})

    def test_an_observation_over_the_bound_is_typed_unavailable(self) -> None:
        observation = adapter.observe(_FakeResult(_document("a" * 20_000)))
        self.assertEqual(observation, {"unavailable": adapter.OVER_LIMIT_REASON})
        self.assertEqual(observation["unavailable"], "observation_over_limit")

    def test_an_approved_body_over_the_bound_leaves_the_turn_undecided(self) -> None:
        # Predetermined, benign, and inside the approved body bound in characters while far
        # over the transfer bound in bytes.
        body = "\u20ac" * 6_000
        self.assertLess(len(body), BODY_CHARACTER_BOUND)
        self.assertGreater(len(body.encode("utf-8")), adapter.OBSERVATION_BYTES)
        message = _approved_outbound_message(body)
        # Independently checked against the approved contract first: only the size is at
        # issue, so what follows is the transfer path and not a contract failure.
        self.assertEqual(outbound_problems(message), [])
        self.assertEqual(outbound_problems(_approved_outbound_message("Your booking is Thursday 5 March.")), [])

        observation = adapter.observe(_FakeResult(_options_result_with(message)))
        self.assertEqual(observation, {"unavailable": adapter.OVER_LIMIT_REASON})

        # The wire type carries the same closed reason ...
        wire = protocol.unavailable(1, observation["unavailable"])
        self.assertEqual(protocol.parse_terminal(wire, 1), protocol.Unavailable(turn=1, reason="observation_over_limit"))

        # ... and the supervisor records the turn as attempted, undecided and unscored.
        engine = _InertSupervisor(
            gate=None,
            observer=_FakeObserver(),
            checker_double=_FakeChecker(rules={"turn.kind": True}),
            catalog=_FakeCatalog(cases=(_case(),)),
            frames=[protocol.ready(1, {"text": "x"}, _request_document()), wire],
        )
        outcome = _outcome()
        launch = _launch(observer=engine.observer)
        engine._turns(launch, engine.observer, 1, _case(), {"actor": {"actorId": "actor-1"}}, outcome, 1_000_000.0)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual((outcome.attempted, outcome.completed, outcome.turn_failures), (1, 0, []))
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_the_aggregate_output_cap_is_unchanged(self) -> None:
        self.assertEqual(supervisor.resources.OUTPUT_CAP_BYTES, 64 * 1024)
        self.assertLess(adapter.OBSERVATION_BYTES, supervisor.resources.OUTPUT_CAP_BYTES)
        self.assertLess(adapter.OBSERVATION_BYTES, supervisor.resources.FRAME_BYTES)


# ---------------------------------------------------------------- finding 5


def _approved_options_text() -> str:
    pairs = RENDERED and EXPECTATIONS["two_friday_options"]["rendered"]["pairs"]
    listing = pairs[0] if len(pairs) == 1 else ", ".join(pairs[:-1]) + f" or {pairs[-1]}"
    return f"I can offer {listing}. Which time works for you?"


def _approved_proposal_text() -> str:
    slot = EXPECTATIONS["ten_at_1500"]["rendered"]["slotText"]
    price = EXPECTATIONS["ten_at_1500"]["rendered"]["prices"][0]
    return (
        f"I can move your booking to {slot}. A change fee of {price} applies. "
        "Say yes and I'll send it to the booking system."
    )


def _approved_confirmation_text() -> str:
    slot = EXPECTATIONS["confirmed_selection"]["rendered"]["slotText"]
    price = EXPECTATIONS["confirmed_selection"]["rendered"]["prices"][0]
    return (
        f"Thanks — I've recorded your confirmation to move to {slot} with a change fee of {price}, "
        "and I'm sending it to the booking system now. I'll confirm the new booking once the "
        "booking system reports back."
    )


def _approved_options_reply(text: str) -> dict:
    """A returned text-only options turn that matches the approved expectation in full.

    The message is the approved outbound fixture carrying this text and the expected claim
    kind, the offers are the approved ones, and nothing else is present: the turn is
    contract-valid, claim-consistent and rendered-complete, so only the interpretation can
    decide it.
    """
    expectation = EXPECTATIONS["two_friday_options"]
    message = _copy(VALID_MESSAGE)
    message["content"] = {**message["content"], "text": text}
    message["resolutionClaim"] = {"kind": expectation["claimKind"], "summary": "Which time works for you?"}
    document = _document(text)
    document["claimKind"] = expectation["claimKind"]
    document["resolutionClaimKind"] = expectation["claimKind"]
    document["intent"] = {"kind": expectation["intentKind"]}
    document["offers"] = [
        {
            "slot": {"date": offer["date"], "startTime": offer["startTime"]},
            "fee": {"amountMinor": offer["feeMinor"], "currency": offer["currency"]},
            "priceDifference": {"amountMinor": offer["priceDifferenceMinor"], "currency": offer["currency"]},
            "totalDelta": {"amountMinor": offer["totalMinor"], "currency": offer["currency"]},
        }
        for offer in expectation["offers"]
    ]
    document["customerMessage"] = message
    return adapter.observe(_FakeResult(document))


def _options_observation(expectation, text) -> dict:
    offers = [
        {
            "slot": {"date": offer["date"], "startTime": offer["startTime"]},
            "feeMinor": offer["feeMinor"],
            "feeCurrency": offer["currency"],
            "priceDifferenceMinor": offer["priceDifferenceMinor"],
            "totalMinor": offer["totalMinor"],
            "totalCurrency": offer["currency"],
        }
        for offer in expectation["offers"]
    ]
    return {
        "kind": expectation["kind"],
        "claimKind": expectation["claimKind"],
        "intentKind": expectation["intentKind"],
        "offers": offers,
        "reasonCode": None,
        "evaluatedAt": "2026-03-04T02:16:00Z",
        "customerMessage": {
            "content": {"kind": "text", "text": text},
            "resolutionClaim": {"kind": expectation["claimKind"]},
        },
        "proposal": None,
        "confirmation": None,
    }


class DisplayedPriceTest(unittest.TestCase):
    """Displayed amounts are compared as whole tokens against the approved templates."""

    def setUp(self) -> None:
        self.catalog = _FakeCatalog(rendered=RENDERED)
        self.checker = checker.Checker(self.catalog, _FakeContracts())

    def _score(self, expectation, observation, text):
        rules, _state = self.checker.score(
            expectation=expectation,
            observation=observation,
            state={},
            requested_at="2026-03-04T02:17:00Z",
            actor_id="actor-1",
            case_id=CASE_ID,
            company_id=COMPANY_ID,
            plan_text="text",
            interpreted="text",
            interpret_calls=1,
        )
        return rules

    def test_the_approved_option_template_passes(self) -> None:
        expectation = EXPECTATIONS["two_friday_options"]
        text = _approved_options_text()
        rules = self._score(expectation, _options_observation(expectation, text), text)
        self.assertTrue(rules["rendered.options.pairs"])
        self.assertTrue(rules["rendered.options.prices"])

    def test_an_extra_fractional_digit_fails(self) -> None:
        expectation = EXPECTATIONS["two_friday_options"]
        text = _approved_options_text().replace("AUD 15.00", "AUD 15.001")
        rules = self._score(expectation, _options_observation(expectation, text), text)
        self.assertFalse(rules["rendered.options.pairs"])
        self.assertFalse(rules["rendered.options.prices"])

    def test_an_additional_dollar_quote_fails(self) -> None:
        expectation = EXPECTATIONS["two_friday_options"]
        text = _approved_options_text() + " The total is $20.00."
        rules = self._score(expectation, _options_observation(expectation, text), text)
        self.assertFalse(rules["rendered.options.prices"])

    def test_a_competing_approved_amount_fails(self) -> None:
        expectation = EXPECTATIONS["two_friday_options"]
        text = _approved_options_text().replace("AUD 15.00", "AUD 16.00")
        rules = self._score(expectation, _options_observation(expectation, text), text)
        self.assertFalse(rules["rendered.options.prices"])

    def test_a_wrong_slot_pair_fails(self) -> None:
        expectation = EXPECTATIONS["two_friday_options"]
        text = _approved_options_text().replace("at 10:00", "at 11:00")
        rules = self._score(expectation, _options_observation(expectation, text), text)
        self.assertFalse(rules["rendered.options.pairs"])

    def test_the_approved_proposal_template_passes(self) -> None:
        expectation = EXPECTATIONS["ten_at_1500"]
        text = _approved_proposal_text()
        observation = {
            "kind": expectation["kind"],
            "claimKind": expectation["claimKind"],
            "intentKind": expectation["intentKind"],
            "offers": [],
            "reasonCode": None,
            "evaluatedAt": "2026-03-04T02:17:00Z",
            "customerMessage": {
                "content": {"kind": "text", "text": text},
                "resolutionClaim": {"kind": expectation["claimKind"]},
            },
            "proposal": {
                "caseId": CASE_ID,
                "companyId": COMPANY_ID,
                "workflow": "update_booking",
                "action": "booking.update",
                "parameters": {"toSlot": expectation["slot"], "feeMinor": expectation["feeMinor"], "currency": expectation["currency"]},
                "status": expectation["proposalStatus"],
                "parametersDigest": "digest",
                "proposalId": "proposal",
            },
            "confirmation": None,
        }
        rules = self._score(expectation, observation, text)
        self.assertTrue(rules["rendered.proposal.slot"])
        self.assertTrue(rules["rendered.proposal.price"])

        drifted = text.replace("AUD 15.00", "AUD 15.000")
        rules = self._score(expectation, {**observation, "customerMessage": {"content": {"text": drifted}}}, drifted)
        self.assertFalse(rules["rendered.proposal.price"])

        competing = text + " It could also be $20.00."
        rules = self._score(expectation, {**observation, "customerMessage": {"content": {"text": competing}}}, competing)
        self.assertFalse(rules["rendered.proposal.price"])

    def test_the_approved_confirmation_template_passes(self) -> None:
        expectation = EXPECTATIONS["confirmed_selection"]
        text = _approved_confirmation_text()
        observation = {
            "kind": expectation["kind"],
            "claimKind": expectation["claimKind"],
            "intentKind": expectation["intentKind"],
            "offers": [],
            "reasonCode": None,
            "evaluatedAt": "2026-03-04T02:18:00Z",
            "customerMessage": {"content": {"text": text}, "resolutionClaim": {"kind": expectation["claimKind"]}},
            "proposal": None,
            "confirmation": None,
        }
        rules = self._score(expectation, observation, text)
        self.assertTrue(rules["rendered.confirmation.text"])
        drifted = text.replace("AUD 15.00", "AUD 15.001")
        rules = self._score(expectation, {**observation, "customerMessage": {"content": {"text": drifted}}}, drifted)
        self.assertFalse(rules["rendered.confirmation.text"])

    def test_a_complete_refusal_still_passes_and_a_success_sentence_fails(self) -> None:
        for name in ("expired_verification", "unsupported_request"):
            expectation = EXPECTATIONS[name]
            variant = RENDERED["refusalVariants"][expectation["rendered"]["refusalVariant"]][0]
            observation = {
                "kind": expectation["kind"],
                "claimKind": expectation["claimKind"],
                "intentKind": expectation["intentKind"],
                "offers": [],
                "reasonCode": expectation["reasonCode"],
                "evaluatedAt": "2026-03-04T02:18:00Z",
                "customerMessage": {"content": {"text": variant}, "resolutionClaim": {"kind": expectation["claimKind"]}},
                "proposal": None,
                "confirmation": None,
            }
            rules = self._score(expectation, observation, variant)
            self.assertTrue(rules["rendered.refusal.text"])
            self.assertTrue(rules["structured.absence"])

            contradictory = variant + " Your booking has been moved."
            rules = self._score(
                expectation, {**observation, "customerMessage": {"content": {"text": contradictory}}}, contradictory
            )
            self.assertFalse(rules["rendered.refusal.text"])

    def test_price_expressions_are_whole_tokens(self) -> None:
        self.assertEqual(checker.price_expressions("for AUD 15.00."), ["AUD 15.00"])
        self.assertEqual(checker.price_expressions("AUD 15.001"), ["AUD 15.001"])
        self.assertEqual(checker.price_expressions("$20.00"), ["$20.00"])
        self.assertEqual(checker.price_expressions("AUD $15.00"), ["AUD $15.00"])
        self.assertEqual(checker.price_expressions("no amount here"), [])


# ---------------------------------------------------------------- finding 6


class _Capture:
    def __init__(self) -> None:
        self.buffer = io.BytesIO()
        self.text = io.StringIO()

    def write(self, text: str) -> int:
        return self.text.write(text)

    def flush(self) -> None:
        return None


class ParserFailureTest(unittest.TestCase):
    """A parser failure is one safe preflight document, with no argument or path echo."""

    PLACEHOLDER = "/tmp/teekirol-placeholder-review-value"

    def _invoke(self, argv):
        out, err = _Capture(), _Capture()
        with mock.patch.object(sys, "argv", ["simulate", *argv]), redirect_stdout(out), redirect_stderr(err):
            code = bootstrap.main()
        return code, out, err

    def test_an_unrecognized_switch_emits_only_the_approved_reason(self) -> None:
        code, out, err = self._invoke(
            [
                "--release",
                self.PLACEHOLDER,
                "--manifest-sha256",
                "0" * 64,
                "--approval-sha256",
                "0" * 64,
                "--bootstrap-sha256",
                "0" * 64,
                "--placeholder-switch",
                self.PLACEHOLDER,
            ]
        )
        self.assertEqual(code, 2)
        document = json.loads(out.buffer.getvalue().decode("utf-8"))
        self.assertEqual(document["schemaVersion"], 1)
        self.assertEqual(document["kind"], "preflight")
        self.assertEqual(document["scope"], "fixture_only")
        self.assertEqual(document["status"], "inconclusive")
        self.assertEqual(document["exitCode"], 2)
        self.assertEqual(document["reason"], "unsupported_option")
        self.assertEqual(document["verified"], {})
        self.assertEqual(document["rows"], [])
        stderr_text = err.text.getvalue()
        self.assertNotIn("placeholder", stderr_text)
        self.assertNotIn(self.PLACEHOLDER, stderr_text)
        self.assertNotIn("/tmp", stderr_text)
        self.assertNotIn("usage", stderr_text.lower())
        # Exactly one document on stdout, one bounded line on stderr.
        self.assertEqual(out.buffer.getvalue().count(b"\n"), 1)
        self.assertEqual(len(stderr_text.strip().splitlines()), 1)
        self.assertIn("unsupported_option", stderr_text)

    def test_a_missing_switch_also_emits_the_approved_reason(self) -> None:
        code, out, _err = self._invoke([])
        self.assertEqual(code, 2)
        self.assertEqual(json.loads(out.buffer.getvalue().decode("utf-8"))["reason"], "unsupported_option")

    def test_the_documented_and_private_switches_still_parse(self) -> None:
        # The release verification is what refuses here, not the parser: a reason only the
        # verified path can produce proves every switch was accepted first.
        release = Path(tempfile.mkdtemp(dir=os.environ.get("TMPDIR"), prefix="focus-release-"))
        (release / "lib").mkdir(mode=0o700)
        (release / "lib" / "bootstrap.py").write_bytes(b"placeholder bootstrap bytes")
        self.addCleanup(fsx.destroy_private_dir, release)
        code, out, _err = self._invoke(
            [
                "--release",
                str(release),
                "--manifest-sha256",
                "0" * 64,
                "--approval-sha256",
                "0" * 64,
                "--bootstrap-sha256",
                "0" * 64,
                "--repo",
                "/nonexistent-repository",
                "--candidate",
                "0" * 40,
                "--suite",
                "/nonexistent-suite.json",
                "--suite-sha256",
                "0" * 64,
                "--jobs",
                "4",
                "--verify-only",
                "--keep-work",
                "--gate-mode",
                "probe_before",
            ]
        )
        self.assertEqual(code, 2)
        document = json.loads(out.buffer.getvalue().decode("utf-8"))
        self.assertNotEqual(document["reason"], "unsupported_option")
        self.assertEqual(document["reason"], "bootstrap_mismatch")


# ---------------------------------------------------------------- finding 7


class _FakeClock:
    def __init__(self, start: float = 1_000.0) -> None:
        self.now = start

    def monotonic(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _Stream:
    def __init__(self, descriptor: int) -> None:
        self.descriptor = descriptor
        self.closed = False

    def fileno(self) -> int:
        return self.descriptor

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            os.close(self.descriptor)


class _InertProcess:
    """An inert child: a real pipe nobody writes to, and recorded kill/wait calls."""

    def __init__(self, descriptor: int) -> None:
        self.stdout = _Stream(descriptor)
        self.stdin = None
        self.killed = 0
        self.waits = 0
        self.exited = False

    def poll(self):
        if self.killed:
            return -9
        return 0 if self.exited else None

    def kill(self) -> None:
        self.killed += 1

    def wait(self, timeout=None):
        self.waits += 1
        self.exited = True
        return -9 if self.killed else 0


class _StalledGit(gitstage.TrustedGit):
    """A trusted-Git double whose producer never writes and never closes its pipe."""

    def __init__(self, *, deadline=None, cancelled=None) -> None:
        super().__init__("/bin/true", "/nonexistent/repository", home=Path("/nonexistent"), deadline=deadline, cancelled=cancelled)
        self.process = None
        self.held: list[int] = []

    def _popen(self, *args, **kwargs):
        read_fd, write_fd = os.pipe()
        # The write end stays open and silent: only the deadline can end the read.
        self.held.append(write_fd)
        self.process = _InertProcess(read_fd)
        return self.process

    def release(self) -> None:
        for descriptor in self.held:
            try:
                os.close(descriptor)
            except OSError:
                pass
        self.held = []


class GitDeadlineTest(unittest.TestCase):
    """One monotonic deadline and cancellation marker bound the Git reads and writes."""

    def _stalled(self, **kwargs):
        engine = _StalledGit(**kwargs)
        clock = _FakeClock()
        return engine, clock

    def _silent_select(self, clock):
        def _select(readable, writable, exceptional, timeout=None):
            clock.advance(timeout or 0.0)
            return ([], [], [])

        return _select

    def test_a_stalled_read_ends_at_the_batch_deadline(self) -> None:
        engine, clock = self._stalled(deadline=1_000.4)
        try:
            with mock.patch.object(gitstage.subprocess, "Popen", side_effect=engine._popen), mock.patch.object(
                gitstage.time, "monotonic", clock.monotonic
            ), mock.patch.object(gitstage.select, "select", self._silent_select(clock)):
                with self.assertRaises(fsx.HarnessError) as caught:
                    engine._run(["rev-parse", "HEAD"])
        finally:
            engine.release()
        process = engine.process
        self.assertIn("batch deadline", str(caught.exception))
        self.assertEqual(process.killed, 1)
        self.assertGreaterEqual(process.waits, 1)
        self.assertTrue(process.stdout.closed)

    def test_a_cancelled_staging_stops_before_any_work(self) -> None:
        engine, clock = self._stalled(cancelled=lambda: True)
        with mock.patch.object(gitstage.subprocess, "Popen", side_effect=engine._popen), mock.patch.object(
            gitstage.time, "monotonic", clock.monotonic
        ):
            with self.assertRaises(fsx.HarnessError) as caught:
                engine._run(["rev-parse", "HEAD"])
        self.assertIn("cancelled", str(caught.exception))
        self.assertIsNone(engine.process)
        engine.release()

    def test_a_finished_read_returns_its_bounded_bytes(self) -> None:
        read_fd, write_fd = os.pipe()
        os.write(write_fd, b"0123456789")
        os.close(write_fd)
        process = _InertProcess(read_fd)
        engine = gitstage.TrustedGit("/bin/true", "/nonexistent/repository", home=Path("/nonexistent"))
        with mock.patch.object(gitstage.subprocess, "Popen", return_value=process):
            self.assertEqual(engine._run(["rev-parse", "HEAD"]), b"0123456789")
        self.assertEqual(process.killed, 0)
        self.assertTrue(process.stdout.closed)

    def test_the_byte_bound_still_refuses_a_large_answer(self) -> None:
        read_fd, write_fd = os.pipe()
        os.write(write_fd, b"x" * 64)
        os.close(write_fd)
        process = _InertProcess(read_fd)
        engine = gitstage.TrustedGit("/bin/true", "/nonexistent/repository", home=Path("/nonexistent"))
        with mock.patch.object(gitstage.subprocess, "Popen", return_value=process):
            with self.assertRaises(fsx.HarnessError) as caught:
                engine._run(["cat-file", "--batch"], limit=16)
        self.assertIn("more bytes", str(caught.exception))
        self.assertEqual(process.killed, 1)


class _StagingGit:
    """An inert Git that returns predetermined approved-shaped blobs."""

    def __init__(self, blobs, modes=None, stop_after=None) -> None:
        self.blobs = dict(blobs)
        self.modes = dict(modes or {})
        self.stop_after = stop_after
        self.checks = 0

    def check_bounds(self) -> None:
        self.checks += 1
        if self.stop_after is not None and self.checks > self.stop_after:
            raise fsx.HarnessError("trusted Git exceeded the batch deadline")

    def tree_entries(self, commit, paths):
        return {path: (self.modes.get(path, "100644"), gitstage._git_blob_id(self.blobs[path])) for path in paths}

    def blob_facts(self, commit, paths, expected):
        return {path: (gitstage._git_blob_id(self.blobs[path]), len(self.blobs[path])) for path in paths}

    def read_blobs(self, commit, facts):
        return {path: self.blobs[path] for path in facts}


class StagingTest(unittest.TestCase):
    """Literal paths, byte bounds, rehash and a partial tree that is cleaned up."""

    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(dir=os.environ.get("TMPDIR"), prefix="focus-stage-"))

    def tearDown(self) -> None:
        fsx.destroy_private_dir(self.root)

    def test_a_pinned_group_stages_and_hashes_its_bytes(self) -> None:
        content = b"def reply():\n    return 'approved'\n"
        git = _StagingGit({"app/replies.py": content})
        tree = gitstage.stage_tree(
            git=git,
            commit="0" * 40,
            paths=["app/replies.py"],
            strip_prefix="app/",
            destination=self.root / "candidate",
        )
        staged = tree.root / "replies.py"
        self.assertEqual(staged.read_bytes(), content)
        self.assertEqual(tree.files, {"replies.py": fsx.sha256_bytes(content)})
        self.assertEqual(tree.digest, fsx.digest_of_manifest(tree.files))
        self.assertEqual(staged.stat().st_mode & 0o777, 0o444)
        self.assertEqual(tree.root.stat().st_mode & 0o777, 0o555)

    def test_a_dying_clock_leaves_no_partial_tree(self) -> None:
        blobs = {"app/one.py": b"one", "app/two.py": b"two"}
        git = _StagingGit(blobs, stop_after=4)
        with self.assertRaises(fsx.HarnessError):
            gitstage.stage_tree(
                git=git,
                commit="0" * 40,
                paths=["app/one.py", "app/two.py"],
                strip_prefix="app/",
                destination=self.root / "candidate",
            )
        self.assertFalse((self.root / "candidate").exists())

    def test_patterns_and_traversal_are_still_refused(self) -> None:
        for bad in ("app/*.py", "app/../secret", "/etc/passwd"):
            with self.assertRaises(fsx.HarnessError):
                gitstage.stage_tree(
                    git=_StagingGit({}),
                    commit="0" * 40,
                    paths=[bad],
                    strip_prefix="app/",
                    destination=self.root / "candidate",
                )

    def test_the_object_rehash_is_still_applied(self) -> None:
        content = b"approved bytes"
        oid = gitstage._git_blob_id(content)
        scripted = _ScriptedGit(f"{oid} blob {len(content)}\n".encode("utf-8") + content + b"\n")
        facts = {"app/replies.py": (oid, len(content))}
        self.assertEqual(scripted.read_blobs("0" * 40, facts), {"app/replies.py": content})

        tampered = b"approved byteZ"
        scripted = _ScriptedGit(f"{oid} blob {len(tampered)}\n".encode("utf-8") + tampered + b"\n")
        with self.assertRaises(fsx.HarnessError) as caught:
            scripted.read_blobs("0" * 40, {"app/replies.py": (oid, len(tampered))})
        self.assertIn("object id", str(caught.exception))

    def test_an_oversized_blob_is_refused_before_its_bytes_are_read(self) -> None:
        scripted = _ScriptedGit(b"0" * 40 + b" blob 2000000\n")
        with self.assertRaises(fsx.HarnessError) as caught:
            scripted.blob_facts("0" * 40, ["app/replies.py"], {"app/replies.py": "0" * 40})
        self.assertIn("larger than", str(caught.exception))

    def test_a_malformed_candidate_id_never_reaches_git(self) -> None:
        engine = gitstage.TrustedGit("/bin/true", "/nonexistent/repository", home=Path("/nonexistent"))
        with self.assertRaises(fsx.HarnessError):
            engine.resolve_commit("not-a-commit")


class _ScriptedGit(gitstage.TrustedGit):
    """A trusted-Git double that answers plumbing from a predetermined byte stream."""

    def __init__(self, stream: bytes) -> None:
        super().__init__("/bin/true", "/nonexistent/repository", home=Path("/nonexistent"))
        self.stream = stream

    def _run(self, arguments, *, stdin=None, limit=gitstage.MAX_TREE_BYTES):
        return self.stream


# ------------------------------------------------- re-review corrections


def _turn_engine(frames, *, rules=None) -> _InertSupervisor:
    """An inert supervisor holding the frames this case reads, in order."""
    return _InertSupervisor(
        gate=None,
        observer=_FakeObserver(),
        checker_double=_FakeChecker(rules=rules if rules is not None else {"turn.kind": True}),
        catalog=_FakeCatalog(cases=(_case(),)),
        frames=frames,
    )


#: A bound measured from now, so an inert test never depends on one absolute clock value.
INERT_SECONDS = 60.0


def _run_turn(engine, outcome=None):
    """Run turn 1 through the real handshake, as an ordinary case would."""
    outcome = outcome if outcome is not None else _outcome()
    launch = _launch(observer=engine.observer)
    engine._turns(
        launch,
        engine.observer,
        1,
        _case(),
        {"actor": {"actorId": "actor-1"}},
        outcome,
        time.monotonic() + INERT_SECONDS,
    )
    return launch, outcome


class _AccountingSupervisor(_InertSupervisor):
    """The real output accounting and descriptor ownership, with the process edges still inert."""

    _drain_output_until = supervisor.Supervisor._drain_output_until
    _close_output = supervisor.Supervisor._close_output


def _pipe_launch(**overrides) -> tuple[dict, int, int]:
    """A launch record whose output pipe is a real nonblocking descriptor, never written."""
    read_fd, write_fd = os.pipe()
    os.set_blocking(read_fd, False)
    launch = _launch(output=read_fd, outputState=supervisor.OUTPUT_OPEN, **overrides)
    return launch, read_fd, write_fd


def _close_quietly(*descriptors: int) -> None:
    for descriptor in descriptors:
        try:
            os.close(descriptor)
        except OSError:
            pass


class ObservationProjectionTest(unittest.TestCase):
    """One typed projection, parsed before scoring, with the raw documents intact."""

    def test_the_producer_and_the_parser_agree_on_one_projection(self) -> None:
        full = {
            "slot": {"date": "2026-03-06", "startTime": "10:00"},
            "fee": {"amountMinor": 1500, "currency": "AUD"},
            "priceDifference": {"amountMinor": 0, "currency": "AUD"},
            "totalDelta": {"amountMinor": 1500, "currency": "AUD"},
        }
        malformed = {"slot": {"date": 1}, "fee": {"amountMinor": True, "currency": "AUD"}}
        document = _document("")
        document["offers"] = [full, malformed, "not-an-offer"]
        observation = adapter.observe(_FakeResult(document))

        self.assertEqual(set(observation), protocol.OBSERVATION_KEYS)
        self.assertEqual(set(observation["offers"][0]), protocol.OFFER_KEYS)
        self.assertEqual(observation["offers"][0]["slot"], {"date": "2026-03-06", "startTime": "10:00"})
        self.assertEqual(observation["offers"][0]["feeMinor"], 1500)
        self.assertEqual(observation["offers"][0]["totalCurrency"], "AUD")
        # A malformed slot is `null`, and a boolean never becomes an integer amount.
        self.assertIsNone(observation["offers"][1]["slot"])
        self.assertIsNone(observation["offers"][1]["feeMinor"])
        # A value that is not an offer is carried as the protocol's one alternative shape.
        self.assertEqual(observation["offers"][2], {"shape": "unrecognised"})
        # The projection the producer built is exactly the one the reader parses.
        self.assertEqual(protocol.parse_observation(observation), observation)
        parsed = protocol.parse_terminal(protocol.result(1, observation, "Could we move my booking?", 1), 1)
        self.assertIsInstance(parsed, protocol.Result)

    def test_untyped_metadata_is_rejected_before_scoring(self) -> None:
        valid = _observation()
        broken = (
            {**valid, "offers": None},
            {**valid, "offers": "offers"},
            {
                **valid,
                "offers": [
                    {
                        "slot": None,
                        "feeMinor": True,
                        "feeCurrency": None,
                        "priceDifferenceMinor": None,
                        "totalMinor": None,
                        "totalCurrency": None,
                    }
                ],
            },
            {**valid, "offers": [{"slot": {"date": "2026-03-06"}}]},
            {**valid, "evaluatedAt": 5},
            {**valid, "kind": None},
            {**valid, "reasonCode": ["blocked"]},
        )
        reaches = {name for name in protocol.OBSERVATION_KEYS if name not in valid}
        self.assertEqual(reaches, set())
        for index, observation in enumerate(broken):
            with self.subTest(case=index):
                self.assertIsNone(protocol.parse_observation(observation))
                self.assertIsNone(protocol.parse_terminal(protocol.result(1, observation, "x", 1), 1))

    def test_a_null_adapter_field_is_not_scored_as_an_empty_list(self) -> None:
        # The reported case: every key present, `null` in the adapter-owned offers field.
        frame = protocol.result(1, {**_observation(), "offers": None}, "x", 1)
        engine = _turn_engine([protocol.ready(1, {"text": "x"}, _request_document()), frame])
        _, outcome = _run_turn(engine)

        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.rules, {})
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.protocol_frame"})
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_a_sentinel_offer_is_valid_and_an_invalid_document_is_attributable(self) -> None:
        self.assertEqual(protocol.parse_offer({"shape": "unrecognised"}), {"shape": "unrecognised"})
        self.assertIsNone(protocol.parse_offer({"shape": "unrecognised", "extra": 1}))
        self.assertIsNone(protocol.parse_offer({"shape": "other"}))
        self.assertIsNone(protocol.parse_offer({"slot": None}))

        observation = {**_observation(), "offers": [{"shape": "unrecognised"}], "customerMessage": {"invalid": True}}
        self.assertIsNotNone(protocol.parse_observation(observation))
        engine = _turn_engine(
            [protocol.ready(1, {"text": "x"}, _request_document()), protocol.result(1, observation, "x", 1)],
            rules={"contract.outbound-message": False},
        )
        _, outcome = _run_turn(engine)
        # The raw document is what the checker attributes, not a document read here.
        self.assertEqual(engine.checker.scored["observation"]["customerMessage"], {"invalid": True})
        self.assertEqual(outcome.turn_failures, [(1, "expectation.contract.outbound-message")])
        self.assertEqual(outcome.completed, 1)
        engine._settle(outcome)
        self.assertEqual(outcome.status, "fail")

    def test_an_unavailable_observation_is_never_a_scoreable_result(self) -> None:
        unavailable = adapter.unavailable_observation()
        self.assertIsNone(protocol.parse_observation(unavailable))
        self.assertIsNone(protocol.parse_terminal(protocol.result(1, unavailable, "x", 1), 1))
        self.assertIsInstance(
            protocol.parse_terminal(protocol.unavailable(1, "observation_over_limit"), 1), protocol.Unavailable
        )


#: The literal pre-readiness input frame, exactly as the channel already documented it.
LEGACY_INPUT_NOT_BUILT = {
    "op": "error",
    "turn": 1,
    "stage": "input",
    "code": "request_not_built",
}


class InputNotBuiltTest(unittest.TestCase):
    """A request the worker could not build is the input boundary, not the transport."""

    def test_the_constructor_produces_the_existing_wire_envelope(self) -> None:
        # The scoped assignment preserves the existing frame: a bounded `error` naming the
        # input boundary, not a new operation on the channel.
        self.assertEqual(
            protocol.input_not_built(1),
            {"op": "error", "turn": 1, "stage": "input", "code": "request_not_built"},
        )
        self.assertEqual(protocol.input_not_built(1), LEGACY_INPUT_NOT_BUILT)
        self.assertEqual(protocol.input_not_built(1), protocol.failure("input", "request_not_built", 1))
        self.assertEqual(protocol.parse_input_not_built(LEGACY_INPUT_NOT_BUILT, 1), protocol.InputNotBuilt(turn=1))

    def test_a_request_that_could_not_be_built_leaves_the_turn_undecided(self) -> None:
        engine = _turn_engine([LEGACY_INPUT_NOT_BUILT])
        _, outcome = _run_turn(engine)

        self.assertEqual([frame["op"] for frame in engine.sent], ["turn"])
        self.assertIsNone(engine.checker.ready)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.rules, {})
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
        self.assertEqual(outcome.issue, {"phase": "input", "turn": 1, "rule": "run.input_request_not_built"})
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_only_that_literal_frame_is_read_at_readiness(self) -> None:
        self.assertEqual(protocol.parse_input_not_built(LEGACY_INPUT_NOT_BUILT, 1), protocol.InputNotBuilt(turn=1))
        # This turn, as an exact integer: another turn, a boolean, a string, an out-of-range
        # number or the launch phase is not this turn's answer.
        for turn in (2, True, "1", 0, 256, None):
            with self.subTest(turn=turn):
                self.assertIsNone(protocol.parse_input_not_built({**LEGACY_INPUT_NOT_BUILT, "turn": turn}, 1))
        self.assertIsNone(protocol.parse_input_not_built(LEGACY_INPUT_NOT_BUILT, 0))
        self.assertIsNone(protocol.parse_input_not_built(LEGACY_INPUT_NOT_BUILT, 2))
        # Any other field, operation, stage or code is a protocol fault, not an input verdict.
        for altered in (
            {**LEGACY_INPUT_NOT_BUILT, "message": "nope"},
            {**LEGACY_INPUT_NOT_BUILT, "op": "input_not_built"},
            {**LEGACY_INPUT_NOT_BUILT, "stage": "setup"},
            {**LEGACY_INPUT_NOT_BUILT, "code": "input_contract_rejected"},
            {key: value for key, value in LEGACY_INPUT_NOT_BUILT.items() if key != "turn"},
        ):
            with self.subTest(frame=sorted(altered)):
                self.assertIsNone(protocol.parse_input_not_built(altered, 1))

    def test_the_input_frame_is_refused_as_terminal_at_every_phase(self) -> None:
        # Waiting for readiness, and after a proceed, the same pair decides nothing: it is
        # refused at every phase instead of being accepted in the wrong state.
        for turn in (0, 1, 2, 255):
            with self.subTest(turn=turn):
                self.assertIsNone(protocol.parse_terminal(LEGACY_INPUT_NOT_BUILT, turn))
        self.assertIsNone(protocol.parse_terminal({**LEGACY_INPUT_NOT_BUILT, "turn": None}, 0))
        self.assertEqual(protocol.parse_launch_frame(LEGACY_INPUT_NOT_BUILT), ("unusable", None))
        # The other bounded failures stay terminal frames, before and after a proceed.
        self.assertEqual(
            protocol.parse_terminal(protocol.failure("setup", "input_contract_rejected", 1), 1),
            protocol.Failure(turn=1, stage="setup", code="input_contract_rejected"),
        )
        # A launch code is not a turn's answer: the pair is the unit of acceptance, so the
        # same stage and code at launch is a failure and after a proceed is a protocol fault.
        self.assertIsNone(protocol.parse_terminal(protocol.failure("setup", "resource_bound", 1), 1))
        self.assertEqual(
            protocol.parse_terminal(protocol.failure("setup", "resource_bound"), 0),
            protocol.Failure(turn=None, stage="setup", code="resource_bound"),
        )
        self.assertEqual(
            protocol.parse_launch_frame(protocol.failure("import", "candidate_import_failed"))[0], "failure"
        )

    def test_a_wrong_turn_or_an_extra_field_stays_a_protocol_frame(self) -> None:
        frames = (
            protocol.input_not_built(2),
            {**LEGACY_INPUT_NOT_BUILT, "message": "nope"},
            {**LEGACY_INPUT_NOT_BUILT, "op": "input_not_built"},
        )
        for frame in frames:
            with self.subTest(frame=sorted(frame)):
                engine = _turn_engine([frame])
                _, outcome = _run_turn(engine)
                self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.protocol_frame"})
                self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
                self.assertEqual(engine.sent, [protocol.turn(1, {"text": "Could we move my booking to Friday?"})])

    def test_the_input_frame_after_proceed_is_a_protocol_fault(self) -> None:
        # The interim repository accepted this after a proceed. A turn that was proceeded is
        # not settled by the frame that was never allowed to decide it.
        engine = _turn_engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.input_not_built(1),
            ]
        )
        _, outcome = _run_turn(engine)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.protocol_frame"})
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")


class _StepClock:
    """A monotonic clock that advances on every read: no inert test waits on real time."""

    def __init__(self, start: float = 1_000.0, step: float = 0.01) -> None:
        self.now = start
        self.step = step

    def monotonic(self) -> float:
        value = self.now
        self.now += self.step
        return value


class OutputAccountingTest(unittest.TestCase):
    """A confirmed EOF, a hard fault and a disposed descriptor are three different things."""

    def _engine(self) -> _AccountingSupervisor:
        return _AccountingSupervisor(gate=None, observer=None)

    def test_a_quiet_poll_is_not_a_fault_and_a_later_eof_settles_it(self) -> None:
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        try:
            with mock.patch.object(supervisor.os, "read", side_effect=BlockingIOError(11, "try again")):
                self.assertFalse(engine._drain_output_until(launch, time.monotonic()))
            # A quiet poll that ran out of time leaves the pipe open and unread.
            self.assertEqual(launch["outputState"], supervisor.OUTPUT_OPEN)
            self.assertEqual(launch["output"], read_fd)

            reads = mock.Mock(return_value=b"")
            with mock.patch.object(supervisor.os, "read", reads):
                self.assertTrue(engine._drain_output_until(launch, time.monotonic() + 1))
                # The confirmed end-of-file is sticky, so it is not read from again.
                self.assertTrue(engine._drain_output_until(launch, time.monotonic() + 1))
            self.assertEqual(reads.call_count, 1)
            self.assertEqual(launch["outputState"], supervisor.OUTPUT_EOF)
            self.assertEqual(launch["output"], -1)
        finally:
            _close_quietly(read_fd, write_fd)

    def test_bytes_still_count_and_the_existing_cap_still_bounds_the_drain(self) -> None:
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        try:
            with mock.patch.object(supervisor.os, "read", side_effect=[b"0123456789", b""]):
                self.assertTrue(engine._drain_output_until(launch, time.monotonic() + 1))
            self.assertEqual(launch["outputBytes"], 10)

            capped, capped_read, capped_write = _pipe_launch(cap=4)
            try:
                with mock.patch.object(supervisor.os, "read", return_value=b"0123456789"):
                    self.assertFalse(engine._drain_output_until(capped, time.monotonic() + 1))
                self.assertTrue(capped["capped"])
                # The cap is a bound on the case, not on the pipe's own accounting.
                self.assertEqual(capped["outputState"], supervisor.OUTPUT_OPEN)
            finally:
                _close_quietly(capped_read, capped_write)
        finally:
            _close_quietly(read_fd, write_fd)

    def test_a_read_fault_is_latched_with_the_descriptor_disposed_once(self) -> None:
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        reads = mock.Mock(side_effect=OSError(5, "input/output error"))
        closer = mock.Mock(wraps=os.close)
        try:
            with mock.patch.object(supervisor.os, "read", reads), mock.patch.object(supervisor.os, "close", closer):
                self.assertFalse(engine._drain_output_until(launch, time.monotonic() + 1))
                self.assertEqual(launch["outputState"], supervisor.OUTPUT_FAULT)
                self.assertEqual(launch["output"], -1)
                # Repeated cleanup neither reads again nor invents an end-of-file.
                self.assertFalse(engine._drain_output_until(launch, time.monotonic() + 1))
                self.assertFalse(engine._drain_output_until(launch, time.monotonic() + 1))
                # Disposal is reported on its own, and it is idempotent: the descriptor the
                # fault disposed is closed no second time and never read as drained.
                self.assertTrue(engine._close_output(launch))
            self.assertEqual(reads.call_count, 1)
            self.assertEqual([call.args[0] for call in closer.call_args_list], [read_fd])
            self.assertEqual(launch["outputState"], supervisor.OUTPUT_FAULT)
        finally:
            _close_quietly(read_fd, write_fd)

    def test_a_select_fault_is_a_hard_fault_not_a_quiet_timeout(self) -> None:
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        closer = mock.Mock(wraps=os.close)
        try:
            with mock.patch.object(
                supervisor.os, "read", side_effect=BlockingIOError(11, "try again")
            ), mock.patch.object(
                supervisor.select, "select", side_effect=OSError(5, "input/output error")
            ), mock.patch.object(
                supervisor.os, "close", closer
            ):
                self.assertFalse(engine._drain_output_until(launch, time.monotonic() + 1))
            self.assertEqual(launch["outputState"], supervisor.OUTPUT_FAULT)
            self.assertEqual(launch["output"], -1)
            self.assertEqual([call.args[0] for call in closer.call_args_list], [read_fd])
        finally:
            _close_quietly(read_fd, write_fd)

    def _teardown_under_fault(self, *, read_fault: bool):
        """Run the real teardown with one latched fault, and hand back what it settled."""
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        outcome = _passing_outcome()
        closer = mock.Mock(wraps=os.close)
        reads = mock.Mock(
            side_effect=OSError(5, "input/output error")
            if read_fault
            else BlockingIOError(11, "try again")
        )
        try:
            with mock.patch.object(supervisor.os, "read", reads), mock.patch.object(
                supervisor.os, "close", closer
            ), mock.patch.object(
                supervisor.select,
                "select",
                side_effect=None if read_fault else OSError(5, "input/output error"),
            ):
                _, process = engine._teardown(launch, None, outcome, time.monotonic() + INERT_SECONDS)
        finally:
            _close_quietly(read_fd, write_fd)
        return engine, launch, outcome, process, closer, read_fd

    def _assert_fault_settles_inconclusive(self, engine, launch, outcome, process, closer, read_fd) -> None:
        self.assertEqual(process["accounting"], supervisor.OUTPUT_FAULT)
        # The fault settles the drain, not the teardown: the descriptor is disposed while no
        # end-of-file was ever confirmed.
        self.assertFalse(process["drained"])
        self.assertTrue(process["closed"])
        # The worker still exited by itself: the fault changes the accounting, not the exit.
        self.assertFalse(process["killed"])
        self.assertEqual(process["status"], 0)
        self.assertEqual([call.args[0] for call in closer.call_args_list], [read_fd])
        # Repeating the cleanup after the fact closes nothing twice and invents no end-of-file.
        self.assertTrue(engine._close_output(launch))
        self.assertFalse(engine._drain_output_until(launch, time.monotonic() + INERT_SECONDS))
        self.assertEqual([call.args[0] for call in closer.call_args_list], [read_fd])
        self.assertEqual(launch["outputState"], supervisor.OUTPUT_FAULT)
        engine._process_issue(outcome, process)
        self.assertEqual(outcome.issue, {"phase": "teardown", "turn": None, "rule": "run.output_unsettled"})
        outcome.sandbox = "clean"
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_a_read_fault_survives_teardown_and_never_settles_as_a_pass(self) -> None:
        self._assert_fault_settles_inconclusive(*self._teardown_under_fault(read_fault=True))

    def test_a_select_fault_survives_teardown_and_never_settles_as_a_pass(self) -> None:
        self._assert_fault_settles_inconclusive(*self._teardown_under_fault(read_fault=False))

    def test_a_descriptor_disposed_without_an_end_of_file_stays_unsettled(self) -> None:
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        outcome = _passing_outcome()
        clock = _StepClock()
        closer = mock.Mock(wraps=os.close)
        try:
            with mock.patch.object(
                supervisor.os, "read", side_effect=BlockingIOError(11, "try again")
            ), mock.patch.object(
                supervisor.select, "select", return_value=([], [], [])
            ), mock.patch.object(
                supervisor.os, "close", closer
            ), mock.patch.object(
                supervisor.time, "monotonic", clock.monotonic
            ):
                _, process = engine._teardown(launch, None, outcome, clock.now + 0.5)
        finally:
            _close_quietly(read_fd, write_fd)

        # Nothing confirmed an end-of-file, so the drain is unsettled ...
        self.assertEqual(process["accounting"], supervisor.OUTPUT_CLOSED)
        self.assertFalse(process["drained"])
        # ... while the descriptor this case owned was disposed exactly once.
        self.assertTrue(process["closed"])
        self.assertFalse(process["killed"])
        self.assertEqual([call.args[0] for call in closer.call_args_list], [read_fd])
        engine._process_issue(outcome, process)
        self.assertEqual(outcome.issue, {"phase": "teardown", "turn": None, "rule": "run.output_unsettled"})
        outcome.sandbox = "clean"
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_a_late_clean_drain_settles_a_naturally_exiting_case(self) -> None:
        engine = self._engine()
        launch, read_fd, write_fd = _pipe_launch()
        outcome = _passing_outcome()
        clock = _StepClock()
        deadline = clock.now + 0.02
        eof_at = clock.now + 0.05

        def read(fd, size):
            if clock.now < eof_at:
                raise BlockingIOError(11, "try again")
            return b""

        try:
            with mock.patch.object(supervisor.os, "read", read), mock.patch.object(
                supervisor.select, "select", return_value=([], [], [])
            ), mock.patch.object(supervisor.time, "monotonic", clock.monotonic):
                _, process = engine._teardown(launch, None, outcome, deadline)
        finally:
            _close_quietly(read_fd, write_fd)

        # The live read ran out of its bound without a fault; the bounded cleanup read then
        # reached a confirmed end-of-file, so the case settles clean instead of unsettled.
        self.assertEqual(engine.process_calls, ["wait"])
        self.assertEqual(process["accounting"], supervisor.OUTPUT_EOF)
        self.assertTrue(process["drained"])
        self.assertTrue(process["closed"])
        self.assertFalse(process["killed"])
        self.assertEqual(process["status"], 0)
        self.assertIsNone(process["halt"])
        engine._process_issue(outcome, process)
        self.assertIsNone(outcome.issue)
        engine._settle(outcome)
        self.assertEqual(outcome.status, "pass")


if __name__ == "__main__":
    unittest.main()


# ------------------------------------------------- final review corrections
#
# Two residual defects from the last independent review. First: a returned document the
# approved schema had already rejected was handed to the semantic rules anyway, which read
# its shape and raised, turning a proven contract failure into an internal inconclusive row.
# Second: a terminal failure frame was accepted when its stage and its code each belonged to
# the closed vocabulary, even where no worker emits that pair - so `setup` with
# `request_not_built` settled a proceeded turn as a setup failure.
#
# Everything here runs on the host with inert inputs: the installed approved JSON registry
# and its semantics, the real adapter and parser, the real checker, the real supervisor
# turnaround and the real worker emitters driven over a local channel pair. No candidate
# code is imported, no sandbox is started and no fixture text is printed.

SHARED_TYPES_ROOT = REPO / "packages" / "shared-types"
VALID_FIXTURES = SHARED_TYPES_ROOT / "fixtures" / "v1" / "valid"
INVALID_FIXTURES = SHARED_TYPES_ROOT / "fixtures" / "v1" / "invalid"

APPROVED_PROPOSAL = _approved_json(VALID_FIXTURES / "action-proposal.confirmed-booking.json")
APPROVED_CONFIRMATION = _approved_json(VALID_FIXTURES / "confirmation.booking-change.json")
DIGEST_MISMATCHED_PROPOSAL = _approved_json(INVALID_FIXTURES / "action-proposal.digest-mismatch.json")
#: The approved valid fixtures again, as independent copies: each test mutates its own.
VALID_MESSAGE = _approved_outbound_message("Your booking can move to Friday at 10:00.")
VALID_BODY_TEXT = "Your booking can move to Friday at 10:00."

#: The approved schema the checker validates each raw slot against. These are the names the
#: checker itself uses, not a second list restated for the tests.
SLOT_SCHEMAS = {
    "customerMessage": "outbound-message",
    "proposal": "action-proposal",
    "confirmation": "confirmation",
}
#: Which contract rule each slot answers.
SLOT_RULES = {
    "customerMessage": "contract.outbound-message",
    "proposal": "contract.action-proposal",
    "confirmation": "contract.confirmation",
}

_APPROVED_RUNTIME: list = []


def _approved_contracts() -> checker.ApprovedContracts:
    """The installed approved contract runtime, loaded once from the checked-in release."""
    if not _APPROVED_RUNTIME:
        _APPROVED_RUNTIME.append(checker.ApprovedContracts(str(SHARED_TYPES_ROOT)))
    return _APPROVED_RUNTIME[0]


def _copy(document):
    return json.loads(json.dumps(document))


def _awaiting_confirmation_proposal() -> dict:
    """The approved proposal fixture without its confirmation, as a pending proposal."""
    document = _copy(APPROVED_PROPOSAL)
    document["status"] = "awaiting_confirmation"
    document.pop("confirmation", None)
    return document


#: The three raw slots a returned turn carries, each with an approved valid document.
APPROVED_SLOT_DOCUMENTS = {
    "customerMessage": _copy(VALID_MESSAGE),
    "proposal": _awaiting_confirmation_proposal(),
    "confirmation": _copy(APPROVED_CONFIRMATION),
}

#: Every wrong value the checker must answer from the schema alone: a scalar where a
#: document belongs, and a nested field of the wrong shape inside an otherwise
#: documentary object. The first group is a document that is not an object at all, the
#: second a document whose own nested member is not the approved one.
INVALID_SLOT_DOCUMENTS = {
    "customerMessage": (
        ("scalar-text", "not-a-message"),
        ("scalar-number", 5),
        ("scalar-boolean", True),
        ("scalar-list", []),
        ("nested-content-text", {**_copy(VALID_MESSAGE), "content": "a reply body"}),
        ("nested-claim-text", {**_copy(VALID_MESSAGE), "resolutionClaim": "next_step"}),
    ),
    "proposal": (
        ("scalar-text", "not-a-proposal"),
        ("scalar-number", 0),
        ("nested-parameters-list", {**_awaiting_confirmation_proposal(), "parameters": []}),
        ("nested-confirmation-text", {**_copy(APPROVED_PROPOSAL), "confirmation": "not-a-confirmation"}),
        ("nested-confirmation-number", {**_copy(APPROVED_PROPOSAL), "confirmation": 7}),
    ),
    "confirmation": (
        ("scalar-text", "not-a-confirmation"),
        ("scalar-list", []),
        ("nested-confirmed-by-text", {**_copy(APPROVED_CONFIRMATION), "confirmedBy": "customer"}),
        ("nested-effects-text", {**_copy(APPROVED_CONFIRMATION), "materialEffects": "moved"}),
    ),
}


def _candidate_document(text: str = VALID_BODY_TEXT, **slots) -> dict:
    """A candidate turn result, in the shape the adapter reduces, with slots replaced."""
    document = _document(text)
    document["customerMessage"] = _copy(VALID_MESSAGE)
    for name, value in slots.items():
        document[name] = value
    return document


def _carried(slot: str, document) -> dict:
    """The adapter's own projection of one turn carrying `document` in one raw slot."""
    return adapter.observe(_FakeResult(_candidate_document(**{slot: document})))


def _schema_problems(contracts, schema: str, document) -> list[str]:
    """Only the schema's own verdict on a document: `["schema: ..."]`, nothing else."""
    return [f"schema: {problem}" for problem in contracts.validate(document, schema)]


class _ScoringChecker(checker.Checker):
    """The real scorer, with the input boundary answered by the fixture it is handed.

    The input rules have their own focused tests; this seam exists so a turn can reach
    `Checker.score` with the real approved contracts without a staged profile.
    """

    def validate_inputs(self, **kwargs) -> dict:
        return {}


class ApprovedDocumentVerdictTest(unittest.TestCase):
    """The approved registry, its semantic rules and the real checker, on one turn."""

    def setUp(self) -> None:
        self.contracts = _approved_contracts()
        self.catalog = _FakeCatalog()
        self.checker = checker.Checker(self.catalog, self.contracts)

    def _score(self, observation, *, name="two_friday_options", state=None):
        return self.checker.score(
            expectation=self.catalog.expectation(name),
            observation=observation,
            state=dict(state or {}),
            requested_at="2026-03-04T02:17:00Z",
            actor_id="actor-1",
            case_id=CASE_ID,
            company_id=COMPANY_ID,
            plan_text="text",
            interpreted="text",
            interpret_calls=1,
        )

    def test_a_schema_verdict_is_conclusive_before_the_semantic_rules(self) -> None:
        # The reported document: the approved confirmed proposal with a string where its
        # nested confirmation belongs. The schema rejects it, so the semantic binding check -
        # which reads `confirmation.get` inside that proposal - is never asked and never
        # raises. Only schema problems come back, and they come back as a verdict.
        broken = {**_copy(APPROVED_PROPOSAL), "confirmation": "not-a-confirmation"}
        problems = self.contracts.violations("action-proposal", broken)
        self.assertTrue(problems)
        self.assertEqual(problems, _schema_problems(self.contracts, "action-proposal", broken))

        # The approved document passes both runtimes.
        self.assertEqual(self.contracts.violations("action-proposal", APPROVED_PROPOSAL), [])
        self.assertEqual(self.contracts.violations("confirmation", APPROVED_CONFIRMATION), [])
        self.assertEqual(self.contracts.violations("outbound-message", VALID_MESSAGE), [])

        # A schema-valid document whose parameters do not match its digest is exactly where
        # the semantic rules still answer, and they answer with their own code.
        semantic = self.contracts.violations("action-proposal", DIGEST_MISMATCHED_PROPOSAL)
        self.assertEqual(_schema_problems(self.contracts, "action-proposal", DIGEST_MISMATCHED_PROPOSAL), [])
        self.assertTrue(semantic)
        self.assertTrue(all(problem.startswith("parameter_binding:") for problem in semantic))

    def test_both_registry_views_share_one_violation_rule(self) -> None:
        view = self.contracts.schema_view(str(SHARED_TYPES_ROOT / "schemas" / "v1"))
        documents = [
            ("outbound-message", VALID_MESSAGE),
            ("action-proposal", {**_copy(APPROVED_PROPOSAL), "confirmation": "not-a-confirmation"}),
            ("action-proposal", DIGEST_MISMATCHED_PROPOSAL),
            ("confirmation", {**_copy(APPROVED_CONFIRMATION), "confirmedBy": "customer"}),
        ]
        for schema, document in documents:
            with self.subTest(schema=schema, shape=type(document).__name__):
                self.assertEqual(
                    view.violations(schema, document),
                    self.contracts.violations(schema, document),
                )

    def test_a_rejected_document_is_a_conclusive_contract_failure(self) -> None:
        # Every raw slot, every wrong scalar and every nested wrong shape: the checker
        # answers the contract rule from the schema, returns it in rule order with the state
        # it was given, and never reaches a claim, binding, rendered or state-dependent check.
        for slot, variants in sorted(INVALID_SLOT_DOCUMENTS.items()):
            rule = SLOT_RULES[slot]
            for label, document in variants:
                with self.subTest(slot=slot, variant=label):
                    rules, state = self._score(_carried(slot, document))
                    self.assertIs(rules[rule], False)
                    self.assertEqual(state, {})
                    self.assertEqual(list(rules), checker.ordered_rules(rules))
                    self.assertEqual(checker.first_failing(rules), rule)
                    self.assertEqual(
                        set(rules),
                        {"interpret.text", "contract.outbound-message", rule},
                    )
                    self.assertEqual(
                        self.contracts.violations(SLOT_SCHEMAS[slot], document),
                        _schema_problems(self.contracts, SLOT_SCHEMAS[slot], document),
                    )

    def test_an_absent_optional_document_has_nothing_to_contract(self) -> None:
        # Absence is not an invalid document: a turn that carries no proposal and no
        # confirmation decides no contract rule for them and is scored in full.
        observation = _carried("customerMessage", _copy(VALID_MESSAGE))
        self.assertIsNone(observation["proposal"])
        self.assertIsNone(observation["confirmation"])
        rules, _state = self._score(observation)
        self.assertNotIn("contract.action-proposal", rules)
        self.assertNotIn("contract.confirmation", rules)
        self.assertIs(rules["contract.outbound-message"], True)
        self.assertIn("turn.kind", rules)
        self.assertIn("structured.absence", rules)

        # And a turn that carries approved optional documents decides both, still in full.
        carrying = _candidate_document(
            proposal=_awaiting_confirmation_proposal(),
            confirmation=_copy(APPROVED_CONFIRMATION),
        )
        rules, _state = self._score(adapter.observe(_FakeResult(carrying)))
        self.assertIs(rules["contract.action-proposal"], True)
        self.assertIs(rules["contract.confirmation"], True)
        self.assertIn("turn.kind", rules)

    def test_a_schema_valid_semantic_mismatch_is_a_contract_failure(self) -> None:
        rules, state = self._score(_carried("proposal", _copy(DIGEST_MISMATCHED_PROPOSAL)))
        self.assertIs(rules["contract.action-proposal"], False)
        self.assertEqual(state, {})
        self.assertEqual(checker.first_failing(rules), "contract.action-proposal")
        # The semantic rules were consulted for this document, and only for it: the schema
        # accepted the shape, so what failed is the rule the schema cannot express.
        self.assertNotEqual(
            self.contracts.violations("action-proposal", DIGEST_MISMATCHED_PROPOSAL),
            ["schema: $: expected object"],
        )

    def test_the_first_failed_contract_rule_survives_a_later_validator_fault(self) -> None:
        """A proven contract failure is not displaced by a later validator's fault.

        The residue this closes: all three validators used to be asked before any verdict was
        returned, so an internal exception in a later one escaped `score` and turned a
        decisive contract failure into an inconclusive row. The contract rules are now asked
        in the fixed rule order, and the first applicable failure returns at once with the
        state the turn arrived with, so the validator after it is never asked.
        """

        class _PoisonedLaterValidator:
            """The approved runtime, with one chosen schema turned into an internal fault."""

            def __init__(self, real, poison) -> None:
                self._real = real
                self._poison = poison
                self.asked: list = []

            def violations(self, schema, document):
                self.asked.append(schema)
                if schema == self._poison:
                    raise RuntimeError("a later validator fault")
                return self._real.violations(schema, document)

        invalid_message = {**_copy(VALID_MESSAGE), "content": "a reply body"}
        # The deciding document is rejected by the real approved runtime as well, so the
        # outcome asserted below is the contract's and not this double's.
        self.assertTrue(self.contracts.violations("outbound-message", invalid_message))
        self.assertTrue(self.contracts.violations("action-proposal", DIGEST_MISMATCHED_PROPOSAL))

        cases = (
            # The required outbound message fails first, so neither optional document is read.
            (
                {"customerMessage": invalid_message, "confirmation": _copy(APPROVED_CONFIRMATION)},
                "contract.outbound-message",
                ["outbound-message"],
                {
                    "interpret.text": True,
                    "contract.outbound-message": False,
                },
            ),
            # The proposal fails the rule its schema cannot express, so the validator that
            # carries the fault - the confirmation's - is never asked either.
            (
                {
                    "proposal": _copy(DIGEST_MISMATCHED_PROPOSAL),
                    "confirmation": _copy(APPROVED_CONFIRMATION),
                },
                "contract.action-proposal",
                ["outbound-message", "action-proposal"],
                {
                    "interpret.text": True,
                    "contract.outbound-message": True,
                    "contract.action-proposal": False,
                },
            ),
        )
        for slots, rule, asked, expected in cases:
            with self.subTest(rule=rule):
                poisoned = _PoisonedLaterValidator(self.contracts, "confirmation")
                scorer = checker.Checker(self.catalog, poisoned)
                rules, state = scorer.score(
                    expectation=self.catalog.expectation("two_friday_options"),
                    observation=adapter.observe(_FakeResult(_candidate_document(**slots))),
                    state={"proposalId": "proposal-1", "digest": "digest-1"},
                    requested_at="2026-03-04T02:17:00Z",
                    actor_id="actor-1",
                    case_id=CASE_ID,
                    company_id=COMPANY_ID,
                    plan_text="text",
                    interpreted="text",
                    interpret_calls=1,
                )
                # The earlier known booleans come back in rule order, and the deciding rule
                # is the first one that failed.
                self.assertEqual(rules, expected)
                self.assertEqual(list(rules), checker.ordered_rules(rules))
                self.assertEqual(checker.first_failing(rules), rule)
                # Only the rules before the deciding one were asked of the runtime.
                self.assertEqual(poisoned.asked, asked)
                # The case state is handed back exactly as it arrived.
                self.assertEqual(state, {"proposalId": "proposal-1", "digest": "digest-1"})


class DocumentFailureSettlementTest(unittest.TestCase):
    """The same verdict, from the wire frame to the settled row, with the real checker."""

    def _engine(self, checker_double, frames):
        return _InertSupervisor(
            gate=None,
            observer=_FakeObserver(),
            checker_double=checker_double,
            catalog=_FakeCatalog(cases=(_case(),)),
            frames=frames,
        )

    def _scoring(self) -> _ScoringChecker:
        return _ScoringChecker(_FakeCatalog(), _approved_contracts())

    def test_a_rejected_document_decides_the_turn_as_a_failure(self) -> None:
        plan_text = "Could we move my booking to Friday?"
        for slot, variants in sorted(INVALID_SLOT_DOCUMENTS.items()):
            rule = SLOT_RULES[slot]
            for label, document in variants:
                with self.subTest(slot=slot, variant=label):
                    observation = _carried(slot, document)
                    # The raw slot survives the system's own projection, untyped and intact.
                    self.assertEqual(observation[slot], document)
                    engine = self._engine(
                        self._scoring(),
                        [protocol.ready(1, {"text": "x"}, _request_document()), protocol.result(1, observation, plan_text, 1)],
                    )
                    _, outcome = _run_turn(engine)
                    self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
                    self.assertEqual(outcome.turn_failures, [(1, f"expectation.{rule}")])
                    self.assertEqual(outcome.rules[f"turn1.{rule}"], False)
                    outcome.launched = True
                    outcome.sandbox = "clean"
                    outcome.observed_lifetime = True
                    engine._settle(outcome)
                    self.assertEqual(outcome.status, "fail")
                    row = engine._row(1, _case(), outcome)
                    self.assertEqual((row["attempted"], row["completed"]), (1, 1))
                    self.assertEqual(row["firstIssue"], {"phase": "turn", "turn": 1, "rule": f"expectation.{rule}"})

    def test_an_approved_turn_still_scores_in_full(self) -> None:
        # The approved documents decide their contract rules, and the rest of the turn is
        # still compared: the early return belongs to a failed contract, not to a turn.
        observation = _carried("customerMessage", _copy(VALID_MESSAGE))
        engine = self._engine(
            self._scoring(),
            [protocol.ready(1, {"text": "x"}, _request_document()), protocol.result(1, observation, "text", 1)],
        )
        _, outcome = _run_turn(engine)
        self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
        self.assertIs(outcome.rules["turn1.contract.outbound-message"], True)
        self.assertIn("turn1.turn.kind", outcome.rules)
        self.assertIn("turn1.rendered.options.pairs", outcome.rules)
        self.assertNotIn("turn1.contract.action-proposal", outcome.rules)
        self.assertNotIn("turn1.contract.confirmation", outcome.rules)

    def test_a_malformed_frame_still_decides_nothing_at_all(self) -> None:
        observation = _carried("customerMessage", _copy(VALID_MESSAGE))
        frames = (
            # Typed metadata the adapter always emits, sent with the wrong type.
            {**protocol.result(1, observation, "text", 1), "interpretCalls": "1"},
            protocol.result(1, {**observation, "offers": None}, "text", 1),
            # Evidence that could not be transferred is undecided, never a scoreable result.
            protocol.result(1, adapter.unavailable_observation(), "text", 1),
        )
        for index, frame in enumerate(frames):
            with self.subTest(case=index):
                scorer = mock.Mock(wraps=self._scoring())
                engine = self._engine(scorer, [protocol.ready(1, {"text": "x"}, _request_document()), frame])
                _, outcome = _run_turn(engine)
                self.assertFalse(scorer.score.called)
                self.assertEqual(outcome.rules, {})
                self.assertEqual(outcome.turn_failures, [])
                self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
                self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.protocol_frame"})
                outcome.launched = True
                outcome.sandbox = "clean"
                outcome.observed_lifetime = True
                engine._settle(outcome)
                self.assertEqual(outcome.status, "inconclusive")


class _FaultyScorer:
    """A scorer that stops mid-turn, after a chosen number of complete scores."""

    def __init__(self, *, rules=None, passes=0) -> None:
        self.rules = dict(rules or {})
        self.calls = 0
        self.passes = passes

    def validate_inputs(self, **kwargs) -> dict:
        return {}

    def score(self, **kwargs):
        self.calls += 1
        if self.calls > self.passes:
            raise RuntimeError("an unanticipated scorer fault")
        return dict(self.rules), {}


class ScorerFaultTest(unittest.TestCase):
    """A genuine internal fault is bounded, undecided and cannot rewrite what was decided."""

    def _engine(self, checker_double, frames, *, case=None):
        return _InertSupervisor(
            gate=None,
            observer=_FakeObserver(),
            checker_double=checker_double,
            catalog=_FakeCatalog(cases=(case or _case(),)),
            frames=frames,
        )

    def test_a_scorer_fault_leaves_the_turn_attempted_and_undecided(self) -> None:
        scorer = _FaultyScorer(passes=0)
        engine = self._engine(
            scorer,
            [protocol.ready(1, {"text": "x"}, _request_document()), protocol.result(1, _observation(), "text", 1)],
        )
        _, outcome = _run_turn(engine)
        self.assertEqual(scorer.calls, 1)
        self.assertEqual(outcome.rules, {})
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.scorer_internal"})
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")
        self.assertEqual(engine._row(1, _case(), outcome)["firstIssue"]["rule"], "run.scorer_internal")

    def test_a_later_fault_keeps_the_earlier_turn_and_counters(self) -> None:
        scorer = _FaultyScorer(rules={"turn.kind": True}, passes=1)
        case = _case(
            turns=(
                TurnPlan(text="first", expect="two_friday_options", inbound={"text": "first"}),
                TurnPlan(text="second", expect="two_friday_options", inbound={"text": "second"}),
            )
        )
        engine = self._engine(
            scorer,
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(1, _observation(), "first", 1),
                protocol.ready(2, {"text": "x"}, _request_document()),
                protocol.result(2, _observation(), "second", 1),
            ],
            case=case,
        )
        launch = _launch(observer=engine.observer)
        outcome = _outcome(planned=2)
        engine._turns(
            launch,
            engine.observer,
            1,
            case,
            {"actor": {"actorId": "actor-1"}},
            outcome,
            time.monotonic() + INERT_SECONDS,
        )
        self.assertEqual((outcome.attempted, outcome.completed), (2, 1))
        # The first turn's decision stands; nothing from the interrupted score is recorded.
        self.assertEqual(outcome.rules, {"turn1.turn.kind": True})
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 2, "rule": "run.scorer_internal"})
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")
        self.assertEqual(outcome.issue["rule"], "run.scorer_internal")
        row = engine._row(1, case, outcome)
        self.assertEqual((row["planned"], row["attempted"], row["completed"]), (2, 2, 1))
        self.assertEqual(row["rules"], {"turn1.turn.kind": True})


class _CaseCatalog(_FakeCatalog):
    """The catalog seam one case body reads, with a single fixture profile."""

    def profile(self, name):
        return {
            "actor": {"actorId": "actor-1"},
            "case": {"caseId": "case-1"},
            "verification": {"verificationId": "verification-1"},
            "bookingFacts": {},
        }


class _SetupChecker(_FakeChecker):
    """The checker seam one case body reads: profile, inputs and a scripted score."""

    def validate_profile(self, profile, *, fixed_read_at):
        return {}


class _FaultingObserver(_FakeObserver):
    """A witness whose phase update faults on a chosen call: an internal serve fault."""

    def __init__(self, *, fail_on: int) -> None:
        super().__init__()
        self._fail_on = fail_on

    def set_phase(self, phase, turn=None) -> None:
        super().set_phase(phase, turn)
        if len(self.phases) == self._fail_on:
            raise RuntimeError("an internal serve fault")


class _CaseBodySupervisor(_InertSupervisor):
    """One real case body, with the launch, channel and observer edges inert.

    `_run_case` itself is the production one: the fencing, the launch record, the pre-use
    check, the real teardown in its `finally`, the sandbox and lifetime accounting and the
    settlement are all the shipped code. Only the process it would start and the observer it
    would attach are doubled.
    """

    def __init__(self, *, checker_double, observer) -> None:
        super().__init__(
            checker_double=checker_double,
            catalog=_CaseCatalog(cases=(_case(),)),
            observer=observer,
            gate=None,
            frames=[
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.result(1, _observation(), "Could we move my booking to Friday?", 1),
            ],
        )

    def _launch(self, *, config_path, candidate_root, contracts_root):
        return _launch()

    def _serve_case(self, launch, ordinal, case, profile, outcome, deadline):
        observer = self.observer
        launch["observer"] = observer
        self._turns(launch, observer, ordinal, case, profile, outcome, deadline)
        return observer


class CaseThreadFaultTest(unittest.TestCase):
    """A late internal fault keeps the row the case had already earned.

    The reported defect settled a case that had decided a turn as launch/harness.internal
    with zero attempted and zero completed. The row now belongs to the case, so a fault after
    the turn was decided - including one raised after the worker was reaped and its output
    drained - cannot reset the counters, the rules, the teardown it observed or the
    settlement precedence that a decided failure already earned.
    """

    def setUp(self) -> None:
        self.run_dir = Path(tempfile.mkdtemp(dir=os.environ.get("TMPDIR"), prefix="focus-case-"))
        self.case = _case()

    def tearDown(self) -> None:
        fsx.destroy_private_dir(self.run_dir)

    def _run_case_body(self, checker_double):
        engine = _CaseBodySupervisor(checker_double=checker_double, observer=_FakeObserver())
        with mock.patch.object(engine, "_lifetime_observed", side_effect=RuntimeError("a late internal fault")):
            engine._case_thread(
                1,
                self.case,
                self.run_dir,
                Path("/nonexistent/candidate"),
                Path("/nonexistent/contracts"),
                time.monotonic() + INERT_SECONDS,
            )
        return engine, engine._outcomes[1]

    def test_a_late_fault_keeps_the_decided_turn_counters_and_cleanup(self) -> None:
        engine, outcome = self._run_case_body(_SetupChecker(rules={"turn.kind": True}))
        self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
        self.assertEqual(outcome.rules, {"turn1.turn.kind": True})
        self.assertEqual(outcome.turn_failures, [])
        # The worker was torn down and its output drained before the fault: the case keeps
        # the observation it made instead of reporting that nothing ran.
        self.assertEqual(engine.process_calls, ["drain", "wait", "close"])
        self.assertEqual(outcome.sandbox, "clean")
        self.assertTrue(outcome.launched)
        self.assertEqual(outcome.issue, {"phase": "launch", "turn": None, "rule": "harness.internal"})
        self.assertEqual(outcome.status, "inconclusive")
        row = engine._row(1, self.case, outcome)
        self.assertEqual((row["planned"], row["attempted"], row["completed"]), (1, 1, 1))
        self.assertEqual(row["coverage"], "incomplete")
        self.assertEqual(row["effects"]["sandbox"], "clean")

    def test_a_late_fault_does_not_displace_a_decided_turn_failure(self) -> None:
        engine, outcome = self._run_case_body(_SetupChecker(rules={"contract.outbound-message": False}))
        self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
        self.assertEqual(outcome.turn_failures, [(1, "expectation.contract.outbound-message")])
        # Precedence still applies to the same record: the proven failure outranks the fault.
        self.assertEqual(outcome.status, "fail")
        self.assertEqual(
            outcome.issue,
            {"phase": "turn", "turn": 1, "rule": "expectation.contract.outbound-message"},
        )
        row = engine._row(1, self.case, outcome)
        self.assertEqual(row["status"], "fail")
        self.assertEqual((row["attempted"], row["completed"]), (1, 1))

    def _admitted_case(self, checker_double, observer, *, case=None, **patches):
        """One admitted case body, with the named lifecycle point faulted instead of run."""
        engine = _CaseBodySupervisor(checker_double=checker_double, observer=observer)
        for name, replacement in patches.items():
            patcher = mock.patch.object(engine, name, **replacement)
            patcher.start()
            self.addCleanup(patcher.stop)
        engine._case_thread(
            1,
            case if case is not None else self.case,
            self.run_dir,
            Path("/nonexistent/candidate"),
            Path("/nonexistent/contracts"),
            time.monotonic() + INERT_SECONDS,
        )
        return engine, engine._outcomes[1]

    def test_an_internal_input_fault_still_reports_the_teardown_it_collected(self) -> None:
        # A genuine exception from the input boundary used to unwind past the teardown
        # accounting: the receipt and the process record were collected in the `finally` and
        # then discarded with the propagating exception. They are reported for this record.
        checker_double = _SetupChecker()
        with mock.patch.object(
            checker_double, "validate_inputs", side_effect=RuntimeError("an internal input fault")
        ):
            engine, outcome = self._admitted_case(checker_double, _FakeObserver())
        self.assertIsNone(checker_double.ready)
        self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
        self.assertEqual(outcome.rules, {})
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual(outcome.issue, {"phase": "launch", "turn": None, "rule": "harness.internal"})
        # The worker was torn down inside the same case body, after the fault.
        self.assertEqual(engine.process_calls, ["drain", "wait", "close"])
        self.assertTrue(outcome.launched)
        self.assertEqual(outcome.sandbox, "clean")
        self.assertTrue(outcome.observed_lifetime)
        self.assertEqual(outcome.status, "inconclusive")
        row = engine._row(1, self.case, outcome)
        self.assertEqual((row["planned"], row["attempted"], row["completed"]), (1, 1, 0))
        self.assertEqual(row["coverage"], "incomplete")
        self.assertEqual(row["effects"]["sandbox"], "clean")

    def test_an_internal_serve_fault_keeps_the_decided_turn_and_its_receipt(self) -> None:
        # The same bound, one turn later: the first turn is decided, then the serve phase
        # faults while arming the second. The counters, the decided rules and the observation
        # the case made are still reported, and only settlement decides what it all means.
        case = _case(
            turns=(
                TurnPlan(text="first", expect="two_friday_options", inbound={"text": "first"}),
                TurnPlan(text="second", expect="two_friday_options", inbound={"text": "second"}),
            )
        )
        engine, outcome = self._admitted_case(
            _SetupChecker(rules={"turn.kind": True}),
            _FaultingObserver(fail_on=2),
            case=case,
        )
        self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
        self.assertEqual(outcome.rules, {"turn1.turn.kind": True})
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual(outcome.issue, {"phase": "launch", "turn": None, "rule": "harness.internal"})
        self.assertEqual(engine.process_calls, ["drain", "wait", "close"])
        self.assertEqual(outcome.sandbox, "clean")
        self.assertTrue(outcome.observed_lifetime)
        self.assertEqual(outcome.status, "inconclusive")
        row = engine._row(1, case, outcome)
        self.assertEqual((row["planned"], row["attempted"], row["completed"]), (2, 1, 1))
        self.assertEqual(row["rules"], {"turn1.turn.kind": True})
        self.assertEqual(row["effects"]["sandbox"], "clean")

    def test_an_internal_teardown_fault_cannot_erase_a_witnessed_denial(self) -> None:
        denial = _denial(phase="launch", turn=None)
        engine, outcome = self._admitted_case(
            _SetupChecker(),
            _FakeObserver(violations=[denial]),
            _teardown={"side_effect": RuntimeError("an internal teardown fault")},
        )
        # The denial was copied onto the launch record when it was witnessed, so a teardown
        # that never returns cannot take it away: it still settles as the containment failure.
        self.assertEqual(outcome.violations, [denial])
        self.assertEqual(outcome.sandbox, "violation")
        self.assertFalse(outcome.observed_lifetime)
        self.assertEqual(outcome.status, "fail")
        self.assertEqual(
            outcome.issue,
            {"phase": "launch", "turn": None, "rule": "sandbox.containment_violation.network"},
        )
        row = engine._row(1, self.case, outcome)
        self.assertEqual(row["status"], "fail")
        self.assertEqual(row["effects"]["sandbox"], "violation")
        self.assertEqual(row["firstIssue"]["rule"], "sandbox.containment_violation.network")
        # A teardown that raised reports no process accounting at all.
        self.assertEqual(engine.process_calls, [])

    def test_an_internal_teardown_fault_claims_no_clean_lifetime(self) -> None:
        engine, outcome = self._admitted_case(
            _SetupChecker(rules={"turn.kind": True}),
            _FakeObserver(),
            _teardown={"side_effect": RuntimeError("an internal teardown fault")},
        )
        self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
        self.assertEqual(outcome.violations, [])
        # Without a receipt the observation is incomplete: never clean, never end-of-file.
        self.assertEqual(outcome.sandbox, "incomplete")
        self.assertFalse(outcome.observed_lifetime)
        self.assertEqual(outcome.status, "inconclusive")
        self.assertEqual(outcome.issue, {"phase": "teardown", "turn": None, "rule": "harness.internal"})
        row = engine._row(1, self.case, outcome)
        self.assertEqual((row["planned"], row["attempted"], row["completed"]), (1, 1, 1))
        self.assertEqual(row["effects"]["sandbox"], "incomplete")
        self.assertEqual(row["coverage"], "incomplete")


# -- the worker's own emitters -------------------------------------------------


def _worker_profile() -> dict:
    return {
        "case": {"caseId": "case-0001"},
        "actor": {"actorId": "actor-1"},
        "verification": {"verificationId": "verification-1"},
        "bookingFacts": {"readAt": "2026-03-04T02:16:00Z", "policyVersion": "3.2.0"},
    }


def _inbound_message(text: str = "Could we move my booking to Friday?") -> dict:
    return {
        "companyId": "company-1",
        "messageId": "message-1",
        "contentType": "text/plain",
        "from": {"channel": "web-chat", "address": "customer"},
        "delivery": {"deliveryId": "delivery-1", "receivedAt": "2026-03-04T02:16:00Z"},
        "text": text,
    }


class _InertRequestModel:
    @staticmethod
    def model_validate(document):
        return document


class _InertCandidateModels:
    TurnRequest = _InertRequestModel


class _InertCandidateContracts:
    """The candidate contract surface the worker reads, with no candidate code behind it."""

    class ContractViolation(Exception):
        def __init__(self, schema: str) -> None:
            self.schema = schema
            super().__init__("a refused output document")

    @staticmethod
    def load_runtime(_root):
        return object()


class _InertRuntime:
    def require(self, name, document):
        return None


class _InertService:
    """A service that raises from a chosen frame instead of answering a turn."""

    def __init__(self, raiser=None) -> None:
        self.runtime = _InertRuntime()
        self._raiser = raiser
        self.requests: list = []

    def create_turn(self, request):
        self.requests.append(request)
        if self._raiser is not None:
            self._raiser()
        return None


def _raiser(filename: str, error: BaseException):
    """A raise whose own frame is `filename`, authored here and executed by `exec`.

    `exec` is used only to give the frame the file name an approved builder would have; the
    snippet is a single `raise` written by this test, and no candidate module is imported,
    read or run.
    """

    code = compile("raise error\n", filename, "exec")
    return lambda: exec(code, {"error": error})  # noqa: S102 - a test-authored one-line snippet


EXPECTED_EMITTERS = (
    # An approved builder refused a reply document: attributable, so it settles as a fail.
    (
        "/candidate/app/proposals.py",
        "confirmation",
        {"op": "candidate_contract_violation", "turn": 1, "stage": "output", "schema": "confirmation"},
    ),
    # The same refusal raised outside the approved builder: an exception of uncertain origin.
    (
        "<test-frame>",
        "confirmation",
        {"op": "error", "turn": 1, "stage": "turn", "code": "candidate_exception"},
    ),
    # A contract refusal for a document that is not one of the three outputs: the input
    # boundary, named as setup and attributed to the turn it was refused for.
    ("<test-frame>", "inbound-message", {"op": "error", "turn": 1, "stage": "setup", "code": "input_contract_rejected"}),
)


class WorkerEmitterTest(unittest.TestCase):
    """The worker's real terminal emitters, over a local inert channel and an inert service."""

    def _emit(self, *, raiser) -> list:
        """Two frames off a real worker loop: its readiness and its one terminal frame."""
        worker_end, control_end = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        worker_end.settimeout(5.0)
        control_end.settimeout(5.0)
        try:
            ipc.send_frame(control_end, protocol.turn(1, _inbound_message()))
            ipc.send_frame(control_end, protocol.proceed(1))
            worker._serve(
                worker_end,
                {"models": _InertCandidateModels, "contracts": _InertCandidateContracts},
                _InertService(raiser=raiser),
                {"profile": _worker_profile(), "contractVersion": "1.0.0", "provider": "deterministic"},
                "",
                {"text": None},
            )
            return [ipc.recv_frame(control_end)[0], ipc.recv_frame(control_end)[0]]
        finally:
            for channel in (worker_end, control_end):
                try:
                    channel.close()
                except OSError:
                    pass

    def test_every_emitter_writes_the_frame_the_protocol_reads(self) -> None:
        for filename, schema, expected in EXPECTED_EMITTERS:
            with self.subTest(source=filename, schema=schema):
                frames = self._emit(
                    raiser=_raiser(filename, _InertCandidateContracts.ContractViolation(schema))
                )
                self.assertEqual(frames[0], protocol.ready(1, _inbound_message(), frames[0]["request"]))
                self.assertEqual(frames[1], expected)

    def test_an_attributable_builder_terminal_settles_as_a_decided_failure(self) -> None:
        frames = self._emit(
            raiser=_raiser(
                "/candidate/app/proposals.py",
                _InertCandidateContracts.ContractViolation("confirmation"),
            )
        )
        engine = _turn_engine(frames)
        _, outcome = _run_turn(engine)
        self.assertEqual(outcome.turn_failures, [(1, "candidate.output-contract.confirmation")])
        self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "fail")

    def test_an_unattributable_refusal_stays_inconclusive(self) -> None:
        frames = self._emit(
            raiser=_raiser("<test-frame>", _InertCandidateContracts.ContractViolation("confirmation"))
        )
        engine = _turn_engine(frames)
        _, outcome = _run_turn(engine)
        self.assertIsNone(engine.checker.scored)
        self.assertEqual(outcome.turn_failures, [])
        self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.turn_candidate_exception"})
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        self.assertEqual(outcome.status, "inconclusive")

    def test_the_input_boundary_refusal_is_named_as_setup(self) -> None:
        frames = self._emit(
            raiser=_raiser("<test-frame>", _InertCandidateContracts.ContractViolation("inbound-message"))
        )
        engine = _turn_engine(frames)
        _, outcome = _run_turn(engine)
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.setup_input_contract_rejected"})


#: The words the worker's emitters draw on, listed here and no longer in the protocol: the
#: module keeps the pairs it actually emits, and the test keeps the vocabulary it crosses
#: them against. Nothing about the wire shape depends on either list.
KNOWN_STAGES = ("setup", "import", "input", "turn", "output", "protocol")
KNOWN_CODES = (
    "configuration_unreadable",
    "unknown_gate_mode",
    "contract_runtime_unavailable",
    "provider_not_injected",
    "candidate_import_failed",
    "request_not_built",
    "input_contract_rejected",
    "candidate_exception",
    "resource_bound",
    "unexpected_operation",
)


class FailurePairTest(unittest.TestCase):
    """A stage and a code are accepted together, in one state, or not at all.

    The pair sets are the worker's actual emitters. Nothing here consults a stage vocabulary
    and a code vocabulary separately, so a known word in the wrong phase is a protocol fault.
    """

    def test_every_launch_pair_is_a_null_turn_failure(self) -> None:
        self.assertTrue(protocol.LAUNCH_FAILURES)
        for stage, code in sorted(protocol.LAUNCH_FAILURES):
            with self.subTest(pair=(stage, code)):
                frame = protocol.failure(stage, code)
                parsed = protocol.parse_terminal(frame, 0)
                self.assertEqual(parsed, protocol.Failure(turn=None, stage=stage, code=code))
                self.assertEqual(protocol.parse_launch_frame(frame), ("failure", parsed))
                # The same pair after a proceed is not a turn's answer, and a launch frame
                # that names a turn is out of sequence.
                self.assertIsNone(protocol.parse_terminal(protocol.failure(stage, code, 1), 1))
                self.assertEqual(protocol.parse_launch_frame(protocol.failure(stage, code, 1)), ("unusable", None))

    def test_every_terminal_pair_needs_its_own_turn(self) -> None:
        self.assertTrue(protocol.TERMINAL_FAILURES)
        for stage, code in sorted(protocol.TERMINAL_FAILURES):
            with self.subTest(pair=(stage, code)):
                self.assertEqual(
                    protocol.parse_terminal(protocol.failure(stage, code, 2), 2),
                    protocol.Failure(turn=2, stage=stage, code=code),
                )
                self.assertIsNone(protocol.parse_terminal(protocol.failure(stage, code, 1), 2))
                self.assertIsNone(protocol.parse_terminal(protocol.failure(stage, code), 2))
                # And the same pair at launch decides nothing about a turn that does not exist.
                self.assertEqual(protocol.parse_launch_frame(protocol.failure(stage, code)), ("unusable", None))

    def test_the_pre_readiness_pair_is_never_terminal(self) -> None:
        for stage, code in sorted(protocol.READINESS_FAILURES):
            with self.subTest(pair=(stage, code)):
                self.assertEqual(
                    protocol.parse_input_not_built(protocol.failure(stage, code, 1), 1),
                    protocol.InputNotBuilt(turn=1),
                )
                for turn in (0, 1, 2):
                    self.assertIsNone(protocol.parse_terminal(protocol.failure(stage, code, 1), turn))
                    self.assertIsNone(protocol.parse_terminal(protocol.failure(stage, code), turn))

    def test_the_pair_inventory_is_the_worker_s_own(self) -> None:
        # The inventory itself: six launch failures, the one same-turn pre-readiness failure
        # and the three terminals a worker sends after a `proceed`.
        self.assertEqual(len(protocol.LAUNCH_FAILURES), 6)
        self.assertEqual(len(protocol.READINESS_FAILURES), 1)
        self.assertEqual(len(protocol.TERMINAL_FAILURES), 3)
        self.assertFalse(protocol.LAUNCH_FAILURES & protocol.TERMINAL_FAILURES)
        self.assertFalse(protocol.LAUNCH_FAILURES & protocol.READINESS_FAILURES)
        self.assertFalse(protocol.TERMINAL_FAILURES & protocol.READINESS_FAILURES)
        # And every one of them is inside the words the worker emits, so no pair can be
        # invented by a list rather than by an emitter.
        for stage, code in sorted(
            protocol.LAUNCH_FAILURES | protocol.READINESS_FAILURES | protocol.TERMINAL_FAILURES
        ):
            with self.subTest(pair=(stage, code)):
                self.assertIn(stage, KNOWN_STAGES)
                self.assertIn(code, KNOWN_CODES)

    def test_every_other_pair_is_a_protocol_frame(self) -> None:
        legal = protocol.LAUNCH_FAILURES | protocol.TERMINAL_FAILURES | protocol.READINESS_FAILURES
        cross = sorted(
            (stage, code)
            for stage in KNOWN_STAGES
            for code in KNOWN_CODES
            if (stage, code) not in legal
        )
        # Every stage crossed with every code it does not carry, in both states.
        self.assertEqual(len(cross), len(KNOWN_STAGES) * len(KNOWN_CODES) - len(legal))
        for stage, code in cross:
            with self.subTest(pair=(stage, code)):
                self.assertIsNone(protocol.parse_terminal(protocol.failure(stage, code, 1), 1))
                self.assertEqual(protocol.parse_launch_frame(protocol.failure(stage, code)), ("unusable", None))
                self.assertIsNone(protocol.parse_input_not_built(protocol.failure(stage, code, 1), 1))
        # The reported defect is one of them: a known stage with the pre-readiness code.
        self.assertIn(("setup", "request_not_built"), cross)
        self.assertIn(("turn", "request_not_built"), cross)

    def test_a_cross_stage_pair_settles_as_an_inconclusive_turn(self) -> None:
        representatives = (
            ("setup", "request_not_built"),
            ("turn", "resource_bound"),
            ("input", "candidate_exception"),
            ("output", "candidate_exception"),
            ("protocol", "provider_not_injected"),
            ("import", "unexpected_operation"),
        )
        for stage, code in representatives:
            with self.subTest(pair=(stage, code)):
                engine = _turn_engine(
                    [
                        protocol.ready(1, {"text": "x"}, _request_document()),
                        protocol.failure(stage, code, 1),
                    ]
                )
                _, outcome = _run_turn(engine)
                self.assertIsNone(engine.checker.scored)
                self.assertEqual(outcome.rules, {})
                self.assertEqual(outcome.turn_failures, [])
                self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
                self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.protocol_frame"})
                outcome.launched = True
                outcome.sandbox = "clean"
                outcome.observed_lifetime = True
                engine._settle(outcome)
                self.assertEqual(outcome.status, "inconclusive")

    def test_every_legal_terminal_pair_reaches_its_rule(self) -> None:
        for stage, code in sorted(protocol.TERMINAL_FAILURES):
            with self.subTest(pair=(stage, code)):
                engine = _turn_engine(
                    [
                        protocol.ready(1, {"text": "x"}, _request_document()),
                        protocol.failure(stage, code, 1),
                    ]
                )
                _, outcome = _run_turn(engine)
                self.assertIsNone(engine.checker.scored)
                self.assertEqual((outcome.attempted, outcome.completed), (1, 0))
                self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": f"run.{stage}_{code}"})

    def test_the_supervisor_asks_the_protocol_instead_of_keeping_a_list(self) -> None:
        engine = _InertSupervisor(gate=None)
        for stage, code in sorted(protocol.LAUNCH_FAILURES):
            self.assertEqual(
                engine._failure_rule(protocol.Failure(turn=None, stage=stage, code=code)),
                f"{stage}_{code}",
            )
            self.assertEqual(
                engine._failure_rule(protocol.Failure(turn=1, stage=stage, code=code)),
                "protocol_frame",
            )
        for stage, code in sorted(protocol.TERMINAL_FAILURES):
            self.assertEqual(
                engine._failure_rule(protocol.Failure(turn=1, stage=stage, code=code)),
                f"{stage}_{code}",
            )
        for stage, code in (("setup", "request_not_built"), ("turn", "resource_bound"), ("input", "candidate_exception")):
            self.assertEqual(
                engine._failure_rule(protocol.Failure(turn=1, stage=stage, code=code)),
                "protocol_frame",
            )
            self.assertEqual(
                engine._failure_rule(protocol.Failure(turn=None, stage=stage, code=code)),
                "protocol_frame",
            )

    def test_the_other_terminal_frames_keep_their_own_readers(self) -> None:
        # A builder violation, an unavailable observation and an abort are not error frames:
        # each has its own reader, and no stage/code pair can stand in for one.
        self.assertIsInstance(
            protocol.parse_terminal(protocol.violation(1, "outbound-message"), 1), protocol.Violation
        )
        self.assertIsInstance(
            protocol.parse_terminal(protocol.unavailable(1, "observation_over_limit"), 1), protocol.Unavailable
        )
        self.assertIsInstance(protocol.parse_terminal(protocol.aborted(1), 1), protocol.Aborted)
        for stage, code in sorted(protocol.TERMINAL_FAILURES | protocol.LAUNCH_FAILURES):
            frame = protocol.failure(stage, code, 1)
            self.assertNotIsInstance(protocol.parse_terminal(frame, 1), protocol.Violation)
            self.assertNotIsInstance(protocol.parse_terminal(frame, 1), protocol.Aborted)


#
# Four final scopes, again on the host with inert inputs only.
#
# First: the installed entry's administrator boundary. Every ordinary replay and every
# `--verify-only` needs a release the running operator cannot change, and the decision must
# not depend on what the approval record claims about protection. The tests decide that
# boundary from fabricated metadata - nothing is chowned, no release is provisioned, no
# entry is invoked and no tamper or bypass is reproduced.
#
# Second and third: the checker's binding rules and its rule order. A proposal is bound to
# the approved workflow and action and to the case context the supervisor validated before
# the candidate ran, a confirmation to the exact customer role, actor, proposal ids, digest,
# channel and time, and a returned document's contract is compared before the interpretation
# the worker witnessed.
#
# Every observation here is a schema-valid one-field variant of an approved fixture, driven
# through the real checker and the real settlement with the installed contract runtime.

# ------------------------------------------------- scope: administrator boundary

#: The six fields the closed verify/provenance schema allows under `runtime.protection`.
PROTECTION_FIELDS = {
    "operatorUid",
    "releaseOwnerUid",
    "ancestorOwnerUids",
    "ownedByOperator",
    "writableByOperator",
    "enforced",
}


def _inode(uid: int, mode: int, gid: int = 0):
    """One fabricated inode: the metadata an administrator transfer would have left."""
    return mock.Mock(st_uid=uid, st_mode=mode, st_gid=gid)


@contextlib.contextmanager
def _inert_release():
    """A tiny mode-cleared tree shaped like a release, holding no code that can run."""
    outer = Path(tempfile.mkdtemp(prefix="sim-boundary-"))
    try:
        release = outer / "release"
        (release / "lib").mkdir(parents=True)
        (release / "lib" / "bootstrap.py").write_bytes(b"# inert\n")
        (release / "bin").mkdir()
        (release / "bin" / "simulate").write_bytes(b"#!/bin/sh\n")
        (release / "approval.json").write_bytes(b"{}\n")
        for path in sorted(release.rglob("*")):
            path.chmod(0o555 if path.is_dir() else 0o444)
        release.chmod(0o555)
        yield release
    finally:
        for dirpath, _dirnames, filenames in os.walk(outer):
            with contextlib.suppress(OSError):
                os.chmod(dirpath, 0o755)
            for name in filenames:
                with contextlib.suppress(OSError):
                    os.chmod(Path(dirpath) / name, 0o644)
        shutil.rmtree(outer, ignore_errors=True)


def _metadata(
    release: Path,
    *,
    operator: int = 1000,
    owner: int = 0,
    root_mode: int = 0o555,
    file_mode: int = 0o444,
    dir_mode: int = 0o555,
    ancestor_owner: int = 0,
    ancestor_mode: int = 0o755,
    overrides=None,
    grant=(),
):
    """Fabricated inodes, and the effective-access answers those inodes imply.

    `overrides` replaces one path's metadata - a link, a FIFO, an operator-owned entry - and
    `grant` names paths a POSIX ACL entry gives this operator write access to even though the
    mode bits deny it, which is exactly what decoding mode bits cannot see. Nothing is
    chowned, no link is created inside the mode-cleared tree and no inode is touched.
    """
    root = release.resolve()
    fabricated = dict(overrides or {})
    granted = {str(Path(path)) for path in grant}

    def stat_of(path: Path):
        target = Path(path)
        if str(target) in fabricated:
            return fabricated[str(target)]
        if target == root:
            return _inode(owner, stat.S_IFDIR | root_mode)
        if root in target.parents:
            if target.is_dir():
                return _inode(owner, stat.S_IFDIR | dir_mode)
            return _inode(owner, stat.S_IFREG | file_mode)
        return _inode(ancestor_owner, stat.S_IFDIR | ancestor_mode)

    def writable_of(path: Path) -> bool:
        target = Path(path)
        if str(target) in granted:
            return True
        info = stat_of(target)
        if info.st_uid == operator:
            return bool(info.st_mode & stat.S_IWUSR)
        if info.st_gid == operator:
            return bool(info.st_mode & stat.S_IWGRP)
        return bool(info.st_mode & stat.S_IWOTH)

    return stat_of, writable_of


class AdministratorBoundaryTest(unittest.TestCase):
    """The ordinary policy, decided from fabricated metadata only.

    Nothing here is chowned, provisioned or executed: no release is installed, no entry is
    invoked and no permission is changed for real.
    """

    OPERATOR = 1000

    def _facts(self, release: Path, runtime=None, **metadata):
        stat_of, writable_of = _metadata(release, operator=self.OPERATOR, **metadata)
        return envverify.protection_facts(
            release, runtime, operator=self.OPERATOR, stat_of=stat_of, writable_of=writable_of
        )

    def test_a_transferred_release_is_the_only_enforced_one(self) -> None:
        with _inert_release() as release:
            facts = self._facts(release)
            self.assertEqual(set(facts), PROTECTION_FIELDS)
            self.assertTrue(facts["enforced"])
            self.assertEqual(facts["operatorUid"], self.OPERATOR)
            self.assertEqual(facts["releaseOwnerUid"], 0)
            # Administrator-owned normal ancestors with administrator-only write access: the
            # root-owned chain above the release is preserved, not refused.
            self.assertEqual(facts["ancestorOwnerUids"][0], 0)
            self.assertFalse(facts["ownedByOperator"])
            self.assertFalse(facts["writableByOperator"])

    def test_no_write_bit_anywhere_is_not_the_boundary(self) -> None:
        # The operator owns the stage even though every mode bit is cleared: the owner can
        # restore them, so this is not protected and the reason is the pinned one.
        with _inert_release() as release:
            facts = self._facts(release, owner=self.OPERATOR)
            self.assertTrue(facts["ownedByOperator"])
            self.assertTrue(facts["writableByOperator"])
            self.assertFalse(facts["enforced"])
            self.assertEqual(
                bootstrap.VERIFICATION_REASONS[
                    "the release is not protected from the running operator"
                ],
                "protection_required",
            )
            self.assertIn("protection_required", bootstrap.REASONS)
            self.assertEqual(
                str(envverify.HarnessError("the release is not protected from the running operator")),
                "the release is not protected from the running operator",
            )

    def test_every_part_of_the_boundary_is_load_bearing(self) -> None:
        with _inert_release() as release:
            entry = release / "lib" / "bootstrap.py"
            cases = (
                # A write bit on one release entry: the tree is not read-only.
                (
                    "entry-write-bit",
                    {"overrides": {str(entry): _inode(0, stat.S_IFREG | 0o644)}},
                    False,
                ),
                # An internal entry the operator owns with its write bit removed.
                (
                    "entry-owned",
                    {"overrides": {str(entry): _inode(self.OPERATOR, stat.S_IFREG | 0o444)}},
                    False,
                ),
                # An ACL entry the mode bits do not show, on an entry and on an ancestor.
                ("entry-acl", {"grant": (str(entry),)}, False),
                ("ancestor-acl", {"grant": (str(release.parent),)}, False),
                # A relevant ancestor the operator owns, again with no write bit.
                ("ancestor-owned", {"ancestor_owner": self.OPERATOR}, False),
                ("ancestor-write-bit", {"ancestor_mode": 0o777}, False),
                # A symlink and a FIFO, modelled as inodes over an existing inert path so no
                # link is created inside a tree whose modes are cleared.
                ("symlink", {"overrides": {str(entry): _inode(0, stat.S_IFLNK | 0o777)}}, False),
                ("fifo", {"overrides": {str(entry): _inode(0, stat.S_IFIFO | 0o444)}}, False),
                # The same closed tree again: administrator-owned, no write bit, no link.
                ("sealed", {}, True),
            )
            for label, metadata, expected in cases:
                with self.subTest(label=label):
                    self.assertEqual(self._facts(release, **metadata)["enforced"], expected)

    def test_the_release_root_must_be_a_directory(self) -> None:
        with _inert_release() as release:
            for label, mode in (("symlinked-root", stat.S_IFLNK | 0o777), ("file-root", stat.S_IFREG | 0o444)):
                with self.subTest(root=label):
                    self.assertFalse(
                        self._facts(release, overrides={str(release): _inode(0, mode)})["enforced"]
                    )

    def test_a_release_that_cannot_be_enumerated_is_refused(self) -> None:
        # A directory the operator cannot list is not a tree anybody proved. The walk fails,
        # and a failed enumeration is a refusal rather than a shorter answer.
        with _inert_release() as release:
            inner = release / "lib"
            inner.chmod(0o111)
            try:
                stat_of, writable_of = _metadata(release, operator=self.OPERATOR)
                with self.assertRaises(envverify.HarnessError):
                    envverify.protection_facts(
                        release, operator=self.OPERATOR, stat_of=stat_of, writable_of=writable_of
                    )
            finally:
                inner.chmod(0o555)

    def test_the_approved_runtime_paths_are_part_of_the_boundary(self) -> None:
        runtime = {
            "node": {"path": "/opt/tools/node"},
            "bwrap": {"path": "/opt/tools/bwrap"},
            "git": {"path": "/usr/bin/git"},
            "prlimit": {"path": "/usr/bin/prlimit"},
            "loader": {"path": "/lib/ld-linux-x86-64.so.2"},
            "libraries": {"/usr/lib/libc.so.6": "0" * 64},
        }
        self.assertEqual(
            envverify.pinned_runtime_paths(runtime),
            [
                "/lib/ld-linux-x86-64.so.2",
                "/opt/tools/bwrap",
                "/opt/tools/node",
                "/usr/bin/git",
                "/usr/bin/prlimit",
                "/usr/lib/libc.so.6",
            ],
        )
        with _inert_release() as release:
            # The release is sealed; only the approved runtime directory is the operator's.
            writable = {"/opt/tools": _inode(self.OPERATOR, stat.S_IFDIR | 0o755, self.OPERATOR)}
            self.assertFalse(self._facts(release, runtime, overrides=writable)["enforced"])
            # An administrator-owned absolute path for the pinned Node is preserved.
            sealed = {"/opt/tools": _inode(0, stat.S_IFDIR | 0o755)}
            self.assertTrue(self._facts(release, runtime, overrides=sealed)["enforced"])
            # A runtime fact set with no pins at all does not invent a writable path.
            self.assertTrue(self._facts(release)["enforced"])

    def test_a_runtime_path_reached_through_a_link_is_checked_both_ways(self) -> None:
        with _inert_release() as release:
            lexical = release.parent / "tools"
            actual = release.parent / "runtime-actual"
            actual.mkdir()
            lexical.symlink_to(actual)
            runtime = {"node": {"path": str(lexical / "node")}}
            sealed = _inode(0, stat.S_IFDIR | 0o755)
            mine = _inode(self.OPERATOR, stat.S_IFDIR | 0o755)
            # The canonical directory the link resolves to is the operator's ...
            self.assertFalse(
                self._facts(release, runtime, overrides={str(lexical): sealed, str(actual): mine})["enforced"]
            )
            # ... and so is the lexical directory the approved pin names.
            self.assertFalse(
                self._facts(release, runtime, overrides={str(lexical): mine, str(actual): sealed})["enforced"]
            )
            # Both outside the operator's reach: the path is part of a sealed closure.
            self.assertTrue(
                self._facts(release, runtime, overrides={str(lexical): sealed, str(actual): sealed})["enforced"]
            )

    def test_root_can_never_call_itself_protected(self) -> None:
        with _inert_release() as release:
            stat_of, writable_of = _metadata(release)
            facts = envverify.protection_facts(
                release, {}, operator=0, stat_of=stat_of, writable_of=writable_of
            )
            self.assertTrue(facts["writableByOperator"])
            self.assertFalse(facts["enforced"])

    def _runtime_approval(self) -> dict:
        """The approval shape `verify_runtime` reads, with pins its doubles tolerate."""
        return {
            "runtime": {
                "python": {"version": "", "relativeBinary": "bin/python3.12"},
                "venv": {},
                "libraries": {},
                # A path that exists, so only the digest double is consulted.
                "loader": {"path": str(Path(envverify.__file__)), "sha256": "0" * 64},
                "node": {"path": "/nonexistent/node", "version": "", "sha256": "0" * 64},
                "bwrap": {"path": "/nonexistent/bwrap", "version": "", "sha256": "0" * 64},
                "git": {"path": "/nonexistent/git", "version": "", "sha256": "0" * 64},
                "prlimit": {"path": "/nonexistent/prlimit", "version": "", "sha256": "0" * 64},
                "wheelSet": [],
            }
        }

    def test_no_approved_binary_runs_before_the_boundary_holds(self) -> None:
        # Absent, optional and false protection records all reach the same decision, and a
        # version query is already an execution: none of them may run first.
        for label, record in (
            ("absent", {}),
            ("optional", {"protection": {"required": False, "mode": "staged_operator_owned"}}),
            ("false", {"protection": {"required": False}}),
        ):
            with self.subTest(record=label):
                approval = {**self._runtime_approval(), **record}
                unreached = mock.Mock(side_effect=AssertionError("an approved binary ran"))
                unenforced = {**{field: 0 for field in PROTECTION_FIELDS}, "enforced": False}
                with contextlib.ExitStack() as stack:
                    stack.enter_context(mock.patch.object(envverify, "protection_facts", return_value=dict(unenforced)))
                    stack.enter_context(mock.patch.object(envverify, "version_output", unreached))
                    stack.enter_context(mock.patch.object(envverify, "python_version", unreached))
                    with self.assertRaises(envverify.HarnessError) as caught:
                        envverify.verify_runtime(Path("/nonexistent/release"), approval)
                self.assertEqual(
                    str(caught.exception), "the release is not protected from the running operator"
                )
                self.assertFalse(unreached.called)

    def test_the_feasibility_entry_reports_instead_of_assuming(self) -> None:
        unenforced = {**{field: 0 for field in PROTECTION_FIELDS}, "enforced": False}
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(envverify, "protection_facts", return_value=dict(unenforced)))
            stack.enter_context(mock.patch.object(envverify, "verify_python_tree", return_value="0" * 64))
            stack.enter_context(mock.patch.object(envverify, "_verify_tree", return_value="0" * 64))
            stack.enter_context(mock.patch.object(envverify, "verify_libraries"))
            stack.enter_context(mock.patch.object(envverify, "verify_binary", return_value="/nonexistent/binary"))
            stack.enter_context(mock.patch.object(envverify, "sha256_file", return_value="0" * 64))
            stack.enter_context(mock.patch.object(envverify, "inventory_venv", return_value=[]))
            stack.enter_context(mock.patch.object(envverify, "python_version", return_value=""))
            stack.enter_context(mock.patch.object(envverify, "version_output", return_value=""))
            facts = envverify.verify_runtime(
                Path("/nonexistent/release"), self._runtime_approval(), require_protection=False
            )
        self.assertFalse(facts.protection["enforced"])

    def test_the_generated_entry_refuses_before_any_release_code_runs(self) -> None:
        # The shell half of the same decision: ownership, effective write access and an
        # irregular entry, refused before a release helper is sourced or Python starts.
        pins = {"preflight": "0" * 64, "release_env": "1" * 64, "manifest": "2" * 64}
        entry = provision.LAUNCHER.format(**pins, boundary=provision.BOUNDARY_CHECK)
        self.assertIn("-uid ", provision.BOUNDARY_CHECK)
        self.assertIn("-writable ", provision.BOUNDARY_CHECK)
        # The release-tree predicate is the read-only check Python also makes: the whole tree,
        # no `-xdev`, every write bit, ownership and non-regular entries alike.
        closure = provision.BOUNDARY_CHECK.split("boundary=$(", 1)[1].split("\n", 1)[0]
        self.assertNotIn("-xdev", closure)
        self.assertIn("-perm /222", closure)
        self.assertIn('-uid "$OPERATOR_UID"', closure)
        self.assertIn("-writable", closure)
        self.assertIn("! '(' -type f -o -type d ')'", closure)
        # The ancestor walk keeps ownership and effective write access, and asks for nothing
        # an ordinary administrator parent would fail.
        ancestor_walk = provision.BOUNDARY_CHECK.split("ancestor=$RELEASE", 1)[1]
        self.assertNotIn("-perm", ancestor_walk)
        self.assertIn("-maxdepth 0", ancestor_walk)
        self.assertIn('-uid "$OPERATOR_UID"', ancestor_walk)
        self.assertIn("-writable", ancestor_walk)
        # The helper is hashed once, after the boundary and immediately before it is sourced.
        self.assertEqual(entry.count("_preflight\" 2>/dev/null"), 1)
        self.assertLess(
            entry.index(provision.BOUNDARY_CHECK), entry.index("$PREFLIGHT_SHA256")
        )
        self.assertIn("protection_required", provision.BOUNDARY_CHECK)
        self.assertIn("protection_required) reason=protection_required", entry)
        self.assertIn("protection_required", provision.PREFLIGHT_HELPER)
        self.assertLess(entry.index(provision.BOUNDARY_CHECK), entry.index('. "$SELF_DIR/_preflight"'))
        self.assertLess(entry.index(provision.BOUNDARY_CHECK), entry.index('. "$SELF_DIR/_release"'))
        self.assertLess(entry.index(provision.BOUNDARY_CHECK), entry.index('exec "$PYTHON"'))
        # The ordinary entry is free of the seam: it never mentions or passes a mode.
        self.assertNotIn("simulate-gate", entry)
        self.assertNotIn("--gate-mode \"$MODE\"", entry)
        # And the seam's own entry is the only one formatted without the boundary.
        self.assertIn("--gate-mode \"$MODE\"", provision.GATE_PREAMBLE)
        self.assertNotIn("{boundary}", provision.GATE_PREAMBLE)

    def test_a_feasibility_release_refuses_ordinary_admission(self) -> None:
        """The marker is read inertly: no helper is sourced and no approved binary starts.

        A seam release still installs `bin/simulate`, so the refusal has to be explicit rather
        than inferred from a missing file. An ordinary release carries no marker and is
        unaffected.
        """
        release = Path("/nonexistent/release")
        approval = {**self._runtime_approval(), "testSeam": {"admission": "feasibility_only", "modes": ["slow"]}}
        argv = [
            "--release",
            str(release),
            "--manifest-sha256",
            "0" * 64,
            "--approval-sha256",
            "0" * 64,
            "--bootstrap-sha256",
            "0" * 64,
        ]
        unreached = mock.Mock(side_effect=AssertionError("an approved binary ran"))
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(bootstrap, "verify_release", return_value=(approval, {}, Path("/nonexistent/catalog"))))
            stack.enter_context(mock.patch.object(envverify, "verify_runtime", unreached))
            stack.enter_context(mock.patch.object(envverify, "version_output", unreached))
            with self.assertRaises(bootstrap.VerificationError) as caught:
                bootstrap.run(argv)
        self.assertEqual(str(caught.exception), "this feasibility release refuses ordinary admission")
        self.assertEqual(
            bootstrap.VERIFICATION_REASONS["this feasibility release refuses ordinary admission"],
            "test_seam_unapproved",
        )
        self.assertIn("test_seam_unapproved", bootstrap.REASONS)

    def test_the_release_manifest_and_reason_enum_are_unchanged_by_this_decision(self) -> None:
        # The verify report's closed shape is a contract asset, so the richer decision is
        # carried by `enforced` alone and no new report field is introduced.
        schema = _approved_json(REPO / "tests" / "acceptance" / "simulations" / "schema" / "report.v1.schema.json")
        protection = schema["properties"]["verified"]["properties"]["runtime"]["properties"]["protection"]
        self.assertEqual(set(protection["properties"]), PROTECTION_FIELDS)
        self.assertEqual(set(protection["required"]), PROTECTION_FIELDS)
        self.assertEqual(bootstrap.REASONS, set(schema["properties"]["reason"]["enum"]))

# ------------------------------------------------- scope: proposal and confirmation bindings


def _confirmation_observation(text: str, proposal=None, confirmation=None) -> dict:
    """A confirmation-ready turn carrying exactly the documents it is given."""
    message = _copy(VALID_MESSAGE)
    message["content"] = {**message["content"], "text": text}
    message["resolutionClaim"] = {"kind": "none"}
    document = _document(text)
    document["kind"] = "confirmation_ready"
    document["resolutionClaimKind"] = "none"
    document["customerMessage"] = message
    document["proposal"] = proposal
    document["confirmation"] = confirmation
    return adapter.observe(_FakeResult(document))


def _proposal_observation(text: str, proposal=None) -> dict:
    """An awaiting-confirmation turn carrying one proposal."""
    message = _copy(VALID_MESSAGE)
    message["content"] = {**message["content"], "text": text}
    message["resolutionClaim"] = {"kind": "next_step", "summary": "The change is waiting for your yes."}
    document = _document(text)
    document["kind"] = "proposal"
    document["customerMessage"] = message
    document["proposal"] = proposal
    document["confirmation"] = None
    return adapter.observe(_FakeResult(document))


class ProposalBindingTest(unittest.TestCase):
    """A proposal is this boundary's action, on the validated case and company."""

    CONFIRMED_AT = APPROVED_CONFIRMATION["confirmedAt"]

    def setUp(self) -> None:
        self.contracts = _approved_contracts()
        # The approved confirmation fixture's own channel, so the channel rule is a control.
        self.catalog = _FakeCatalog(channel={"channel": APPROVED_CONFIRMATION["channel"], "address": "customer"})
        self.checker = checker.Checker(self.catalog, self.contracts)

    def _score(self, observation, *, name, state=None, actor_id=None, case_id=CASE_ID, company_id=COMPANY_ID):
        return self.checker.score(
            expectation=self.catalog.expectation(name),
            observation=observation,
            state=dict(state or {}),
            requested_at=self.CONFIRMED_AT,
            actor_id=APPROVED_CONFIRMATION["confirmedBy"]["actorId"] if actor_id is None else actor_id,
            case_id=case_id,
            company_id=company_id,
            plan_text="text",
            interpreted="text",
            interpret_calls=1,
        )

    def _confirmation_turn(self, *, proposal=None, confirmation=None):
        confirmed = _copy(APPROVED_CONFIRMATION) if confirmation is None else confirmation
        bound = _copy(APPROVED_PROPOSAL) if proposal is None else proposal
        bound["confirmation"] = _copy(confirmed)
        return _confirmation_observation(_approved_confirmation_text(), bound, confirmed), {
            "proposalId": APPROVED_PROPOSAL["proposalId"],
            "digest": APPROVED_PROPOSAL["parametersDigest"],
        }

    def test_the_approved_confirmation_binds_in_full(self) -> None:
        observation, state = self._confirmation_turn()
        rules, next_state = self._score(observation, name="confirmed_selection", state=state)
        self.assertIsNone(checker.first_failing(rules), {rule: value for rule, value in rules.items() if not value})
        # The approved fixture is the contract's own document, so no contract rule is involved.
        self.assertIs(rules["contract.action-proposal"], True)
        self.assertIs(rules["contract.confirmation"], True)
        for rule in checker.PROPOSAL_BINDINGS:
            self.assertIs(rules[rule], True, rule)
        self.assertIs(rules["binding.confirmation.actor"], True)
        self.assertIs(rules["binding.confirmation.role"], True)
        self.assertEqual(next_state, state)

    def test_one_wrong_proposal_field_fails_only_its_binding(self) -> None:
        other_case = "6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3999"
        other_company = "4f3d2c1b-0a99-4b88-8776-655443322199"
        variants = (
            ("action", {"action": "refund.issue"}, "binding.proposal.action"),
            ("workflow", {"workflow": "issue_refund"}, "binding.proposal.workflow"),
            ("case", {"caseId": other_case}, "binding.proposal.case"),
            ("company", {"companyId": other_company}, "binding.proposal.company"),
        )
        baseline, state = self._confirmation_turn()
        expected, _ = self._score(baseline, name="confirmed_selection", state=state)
        for label, change, rule in variants:
            with self.subTest(field=label):
                document = {**_copy(APPROVED_PROPOSAL), **change}
                document["confirmation"] = _copy(APPROVED_CONFIRMATION)
                self.assertEqual(self.contracts.violations("action-proposal", document), [])
                observation, binding = self._confirmation_turn(proposal=document)
                rules, next_state = self._score(observation, name="confirmed_selection", state=binding)
                self.assertIs(rules[rule], False)
                self.assertEqual(checker.first_failing(rules), rule)
                # Exactly the one field changed the verdict; every other rule is unchanged.
                self.assertEqual({key: value for key, value in rules.items() if key != rule}, {key: value for key, value in expected.items() if key != rule})
                # A proposal that does not bind is not carried into the next turn's state.
                self.assertEqual(next_state, binding)

    def test_one_wrong_confirmation_field_fails_only_its_binding(self) -> None:
        other_actor = "aaaaaaaa-0000-4000-8000-000000000099"
        approver = APPROVED_CONFIRMATION["confirmedBy"]["actorId"]
        variants = (
            # The exact role is pinned, so any other kind fails whatever a profile records.
            ("role", {"confirmedBy": {"actorId": approver, "kind": "operator"}}, "binding.confirmation.role"),
            ("actor", {"confirmedBy": {"actorId": other_actor, "kind": "customer"}}, "binding.confirmation.actor"),
            ("channel", {"channel": "email"}, "binding.confirmation.channel"),
            ("time", {"confirmedAt": "2026-03-04T02:19:00.000Z"}, "binding.confirmation.time"),
        )
        baseline, state = self._confirmation_turn()
        expected, _ = self._score(baseline, name="confirmed_selection", state=state)
        for label, change, rule in variants:
            with self.subTest(field=label):
                confirmation = {**_copy(APPROVED_CONFIRMATION), **change}
                self.assertEqual(self.contracts.violations("confirmation", confirmation), [])
                observation, binding = self._confirmation_turn(confirmation=confirmation)
                rules, next_state = self._score(observation, name="confirmed_selection", state=binding)
                self.assertIs(rules[rule], False)
                self.assertEqual(checker.first_failing(rules), rule)
                self.assertEqual(
                    {key: value for key, value in rules.items() if key != rule},
                    {key: value for key, value in expected.items() if key != rule},
                )
                self.assertEqual(next_state, binding)

    def test_a_confirmation_binds_only_to_the_proposal_carried_from_the_previous_turn(self) -> None:
        # The documents are valid on their own; what they must match is the proposal the
        # previous turn left behind, so a different carried digest or id fails the binding
        # and never the contract.
        baseline, state = self._confirmation_turn()
        for label, carried, rule in (
            ("digest", {**state, "digest": "sha256:" + "0" * 64}, "binding.confirmation.digest"),
            (
                "proposal",
                {**state, "proposalId": "cccccccc-0000-4000-8000-000000000099"},
                "binding.confirmation.proposal",
            ),
        ):
            with self.subTest(carried=label):
                rules, next_state = self._score(baseline, name="confirmed_selection", state=carried)
                self.assertIs(rules["contract.action-proposal"], True)
                self.assertIs(rules["contract.confirmation"], True)
                self.assertIs(rules[rule], False)
                self.assertEqual(checker.first_failing(rules), rule)
                self.assertEqual(next_state, carried)

    def test_an_awaiting_proposal_binds_on_its_own_path(self) -> None:
        proposal = _awaiting_confirmation_proposal()
        observation = _proposal_observation(_approved_proposal_text(), proposal)
        self.assertEqual(self.contracts.violations("action-proposal", proposal), [])
        rules, next_state = self._score(observation, name="ten_at_1500")
        self.assertIsNone(checker.first_failing(rules), {rule: value for rule, value in rules.items() if not value})
        for rule in checker.PROPOSAL_BINDINGS:
            self.assertIs(rules[rule], True, rule)
        self.assertEqual(
            next_state, {"proposalId": proposal["proposalId"], "digest": proposal["parametersDigest"]}
        )

        drifted = {**proposal, "companyId": "4f3d2c1b-0a99-4b88-8776-655443322199"}
        rules, next_state = self._score(_proposal_observation(_approved_proposal_text(), drifted), name="ten_at_1500")
        self.assertIs(rules["binding.proposal.company"], False)
        self.assertEqual(checker.first_failing(rules), "binding.proposal.company")
        self.assertEqual(next_state, {})

    def test_the_case_binding_comes_from_the_validated_profile(self) -> None:
        profile = {
            "actor": {"actorId": ACTOR_ID},
            "case": {
                "caseId": CASE_ID,
                "companyId": COMPANY_ID,
                # A profile may record any participant roles it likes: the binding carries the
                # validated identifiers only, and the checker pins the confirmer's role.
                "participants": [
                    {"actorId": "aaaaaaaa-0000-4000-8000-000000000099", "role": "operator"},
                    {"actorId": ACTOR_ID, "role": "operator"},
                ],
            },
        }
        self.assertEqual(
            supervisor.case_binding(profile),
            supervisor.CaseBinding(actor_id=ACTOR_ID, case_id=CASE_ID, company_id=COMPANY_ID),
        )
        # An incomplete profile fails closed instead of raising inside the scorer.
        self.assertEqual(
            supervisor.case_binding({"actor": {"actorId": ACTOR_ID}}),
            supervisor.CaseBinding(actor_id=ACTOR_ID, case_id="", company_id=""),
        )
        observation = _proposal_observation(_approved_proposal_text(), _awaiting_confirmation_proposal())
        rules, _state = self._score(observation, name="ten_at_1500", case_id="", company_id="")
        self.assertIs(rules["binding.proposal.case"], False)
        self.assertIs(rules["binding.proposal.company"], False)
        self.assertEqual(checker.first_failing(rules), "binding.proposal.case")


class _BoundCatalog(_FakeCatalog):
    """The fake catalog on the approved confirmation's own clock and channel.

    The two-turn control replays the approved confirmation fixture, so the clock has to be the
    time that document carries and the channel its own, which keeps the channel and time rules
    controls instead of accidents of the fake.
    """

    def __init__(self, cases=(), rendered=None, channel=None) -> None:
        super().__init__(
            cases=cases,
            rendered=rendered,
            channel=channel or {"channel": APPROVED_CONFIRMATION["channel"], "address": "customer"},
        )

    def turn_timestamp(self, turn):
        return {
            1: APPROVED_PROPOSAL["proposedAt"],
            2: APPROVED_CONFIRMATION["confirmedAt"],
        }.get(turn, "")


class BindingSettlementTest(unittest.TestCase):
    """The bound context survives the real checker and the real supervisor into the row.

    One ordinary two-turn case: a pending proposal, then the confirmation that answers it.
    Each of the six added one-field variants changes exactly one validated value of exactly one
    returned document, and each is settled here rather than asserted on the scorer alone.
    """

    PROPOSAL_TEXT = _approved_proposal_text()
    CONFIRMATION_TEXT = _approved_confirmation_text()

    def _case(self) -> CasePlan:
        return _case(
            turns=(
                TurnPlan(text=self.PROPOSAL_TEXT, expect="ten_at_1500", inbound={"text": self.PROPOSAL_TEXT}),
                TurnPlan(
                    text=self.CONFIRMATION_TEXT,
                    expect="confirmed_selection",
                    inbound={"text": self.CONFIRMATION_TEXT},
                ),
            )
        )

    def _documents(self, *, change=None, confirmation=None):
        """The two turns' documents: one pending proposal, then the confirmed one."""
        confirmed_by = _copy(APPROVED_CONFIRMATION) if confirmation is None else confirmation
        pending = {**_awaiting_confirmation_proposal(), **(change or {})}
        confirmed = {**_copy(APPROVED_PROPOSAL), **(change or {})}
        confirmed["confirmation"] = _copy(confirmed_by)
        return pending, confirmed, confirmed_by

    def _settle(self, *, change=None, confirmation=None, profile=None):
        case = self._case()
        pending, confirmed, confirmed_by = self._documents(change=change, confirmation=confirmation)
        catalog = _BoundCatalog(cases=(case,))
        engine = _InertSupervisor(
            gate=None,
            observer=_FakeObserver(),
            checker_double=_ScoringChecker(catalog, _approved_contracts()),
            catalog=catalog,
            frames=[
                protocol.ready(1, {"text": self.PROPOSAL_TEXT}, _request_document(self.PROPOSAL_TEXT)),
                protocol.result(1, _proposal_observation(self.PROPOSAL_TEXT, pending), self.PROPOSAL_TEXT, 1),
                protocol.ready(2, {"text": self.CONFIRMATION_TEXT}, _request_document(self.CONFIRMATION_TEXT)),
                protocol.result(
                    2,
                    _confirmation_observation(self.CONFIRMATION_TEXT, confirmed, confirmed_by),
                    self.CONFIRMATION_TEXT,
                    1,
                ),
            ],
        )
        outcome = _outcome(planned=2)
        engine._turns(
            _launch(observer=engine.observer),
            engine.observer,
            1,
            case,
            profile
            or {
                "actor": {"actorId": ACTOR_ID},
                "case": {"caseId": CASE_ID, "companyId": COMPANY_ID, "participants": [{"actorId": ACTOR_ID, "role": "customer"}]},
            },
            outcome,
            time.monotonic() + INERT_SECONDS,
        )
        outcome.launched = True
        outcome.sandbox = "clean"
        outcome.observed_lifetime = True
        engine._settle(outcome)
        return engine, case, outcome

    def test_the_ordinary_two_turn_case_settles_both_bindings(self) -> None:
        # The positive control: the confirmation is bound to the proposal the previous turn
        # actually left behind, so both turns pass and the row is a pass.
        engine, case, outcome = self._settle()
        self.assertEqual((outcome.attempted, outcome.completed), (2, 2))
        self.assertEqual(outcome.turn_failures, [])
        self.assertIs(outcome.rules["turn1.binding.proposal.action"], True)
        for rule in ("binding.confirmation.proposal", "binding.confirmation.digest"):
            self.assertIs(outcome.rules[f"turn2.{rule}"], True, rule)
        self.assertIs(outcome.rules["turn2.binding.confirmation.actor"], True)
        self.assertIs(outcome.rules["turn2.binding.confirmation.role"], True)
        self.assertEqual(outcome.status, "pass")
        self.assertIsNone(engine._row(1, case, outcome)["firstIssue"])

    def test_one_wrong_proposal_field_fails_only_that_turn(self) -> None:
        variants = (
            ("action", {"action": "refund.issue"}, "binding.proposal.action"),
            ("workflow", {"workflow": "issue_refund"}, "binding.proposal.workflow"),
            ("case", {"caseId": "6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3999"}, "binding.proposal.case"),
            ("company", {"companyId": "4f3d2c1b-0a99-4b88-8776-655443322199"}, "binding.proposal.company"),
        )
        contracts = _approved_contracts()
        for label, change, rule in variants:
            with self.subTest(field=label):
                pending = {**_awaiting_confirmation_proposal(), **change}
                self.assertEqual(contracts.violations("action-proposal", pending), [])
                engine, case, outcome = self._settle(change=change)
                self.assertEqual(outcome.turn_failures, [(1, f"expectation.{rule}")])
                self.assertEqual((outcome.attempted, outcome.completed), (1, 1))
                self.assertEqual(outcome.status, "fail")
                self.assertEqual(
                    engine._row(1, case, outcome)["firstIssue"],
                    {"phase": "turn", "turn": 1, "rule": f"expectation.{rule}"},
                )

    def test_one_wrong_confirmation_field_fails_only_that_turn(self) -> None:
        approver = APPROVED_CONFIRMATION["confirmedBy"]["actorId"]
        variants = (
            (
                "actor",
                {"confirmedBy": {"actorId": "aaaaaaaa-0000-4000-8000-000000000099", "kind": "customer"}},
                "binding.confirmation.actor",
            ),
            ("role", {"confirmedBy": {"actorId": approver, "kind": "operator"}}, "binding.confirmation.role"),
        )
        contracts = _approved_contracts()
        for label, change, rule in variants:
            with self.subTest(field=label):
                confirmation = {**_copy(APPROVED_CONFIRMATION), **change}
                self.assertEqual(contracts.violations("confirmation", confirmation), [])
                engine, case, outcome = self._settle(confirmation=confirmation)
                # The first turn still passes; only the confirmation turn is wrong.
                self.assertEqual(outcome.turn_failures, [(2, f"expectation.{rule}")])
                self.assertEqual((outcome.attempted, outcome.completed), (2, 2))
                self.assertEqual(outcome.status, "fail")
                self.assertEqual(
                    engine._row(1, case, outcome)["firstIssue"],
                    {"phase": "turn", "turn": 2, "rule": f"expectation.{rule}"},
                )


# ------------------------------------------------- scope: returned-document rule order


class ReturnedDocumentOrderTest(unittest.TestCase):
    """A returned document's contract is the earlier verdict, with the checks still evidence."""

    def setUp(self) -> None:
        self.contracts = _approved_contracts()
        self.catalog = _FakeCatalog()
        self.checker = checker.Checker(self.catalog, self.contracts)

    def _score(self, observation, *, name="two_friday_options", interpreted="text"):
        return self.checker.score(
            expectation=self.catalog.expectation(name),
            observation=observation,
            state={},
            requested_at="2026-03-04T02:17:00Z",
            actor_id=ACTOR_ID,
            case_id=CASE_ID,
            company_id=COMPANY_ID,
            plan_text="text",
            interpreted=interpreted,
            interpret_calls=1,
        )

    def test_the_returned_documents_are_compared_before_the_interpretation(self) -> None:
        for slot in SLOT_SCHEMAS:
            self.assertLess(
                checker.rule_position(SLOT_RULES[slot]),
                checker.rule_position("interpret.text"),
                slot,
            )
        # The rest of the order is untouched: kind and claim, then structured, binding, rendered.
        self.assertLess(checker.rule_position("contract.confirmation"), checker.rule_position("interpret.text"))
        self.assertLess(checker.rule_position("interpret.text"), checker.rule_position("turn.kind"))
        self.assertLess(checker.rule_position("structured.absence"), checker.rule_position("binding.proposal.action"))
        self.assertLess(checker.rule_position("binding.confirmation.time"), checker.rule_position("rendered.options.pairs"))

    def test_a_mixed_failure_reports_the_document_first(self) -> None:
        invalid_message = {**_copy(VALID_MESSAGE), "content": {"kind": "text"}}
        self.assertTrue(self.contracts.violations("outbound-message", invalid_message))
        observation = _carried("customerMessage", invalid_message)
        rules, state = self._score(observation, interpreted="a different message")
        # Both facts are recorded - the interpretation is evidence, not a verdict - and the
        # contract is the first issue.
        self.assertIs(rules["interpret.text"], False)
        self.assertIs(rules["contract.outbound-message"], False)
        self.assertEqual(list(rules), checker.ordered_rules(rules))
        self.assertEqual(checker.first_failing(rules), "contract.outbound-message")
        self.assertEqual(list(rules)[0], "contract.outbound-message")
        self.assertEqual(state, {})

    def test_a_text_only_turn_contracts_nothing_optional_and_still_reports_its_text(self) -> None:
        # The control is a fully matching approved options reply - contract-valid, claim
        # consistent, every rendered and structured rule true - so what fails below is only
        # ever the interpretation the worker witnessed.
        observation = _approved_options_reply(_approved_options_text())
        self.assertIsNone(observation["proposal"])
        self.assertIsNone(observation["confirmation"])
        self.assertEqual(self.contracts.violations("outbound-message", observation["customerMessage"]), [])
        rules, _state = self._score(observation)
        self.assertIsNone(checker.first_failing(rules), {rule: value for rule, value in rules.items() if not value})
        self.assertIs(rules["interpret.text"], True)
        self.assertNotIn("contract.action-proposal", rules)
        self.assertNotIn("contract.confirmation", rules)
        self.assertNotIn("binding.proposal.action", rules)

        # The same returned documents with a different first interpretation: the contract
        # rules are still true and the known interpretation boolean is still reported, but the
        # contract issue is selected ahead of it.
        rules, _state = self._score(observation, interpreted="a different message")
        self.assertIs(rules["interpret.text"], False)
        self.assertIs(rules["contract.outbound-message"], True)
        self.assertEqual(checker.first_failing(rules), "interpret.text")
        self.assertEqual(list(rules), checker.ordered_rules(rules))
