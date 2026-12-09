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

import io
import json
import os
import signal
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
from simlib import adapter, checker, fsx, gitstage, protocol, supervisor  # noqa: E402
from simlib.catalog import CasePlan, TurnPlan  # noqa: E402

CATALOG_PATH = REPO / "tests" / "acceptance" / "simulations" / "fixtures" / "catalog.booking-v1.json"


def approved_catalog_document() -> dict:
    with CATALOG_PATH.open("rb") as handle:
        return json.loads(handle.read().decode("utf-8"))


APPROVED = approved_catalog_document()
RENDERED = APPROVED["rendered"]
EXPECTATIONS = APPROVED["expectations"]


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
        engine = self._engine(
            [
                protocol.ready(1, {"text": "x"}, _request_document()),
                protocol.failure("setup", "resource_bound", 1),
            ]
        )
        outcome = _outcome()
        self._run(engine, outcome)
        self.assertEqual(outcome.issue, {"phase": "turn", "turn": 1, "rule": "run.setup_resource_bound"})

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
        self.assertEqual(
            protocol.parse_terminal(protocol.failure("setup", "resource_bound", 1), 1),
            protocol.Failure(turn=1, stage="setup", code="resource_bound"),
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
