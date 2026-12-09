"""The typed per-turn control protocol, shared by the supervisor and one worker.

Both sides of the channel build and read the same frames here, so there is exactly one
definition of what a turn handshake is. A turn is a fixed sequence and nothing else:

1. the supervisor releases turn `n` with the inbound message it built (`turn`);
2. the worker echoes that message and the documented request it built (`turn_ready`);
3. the supervisor validates the input boundary and answers `proceed` or `abort`;
4. after `proceed` the worker sends exactly one terminal frame for turn `n`: a `result`,
   a typed `observation_unavailable`, a `candidate_contract_violation`, an `error`, or
   `aborted`.

Every frame that belongs to a turn carries that turn's number, and every reader checks it
against the turn it is waiting for. A frame whose shape is not exactly the documented one,
whose turn is missing or different, or which arrives out of sequence cannot decide anything
about the candidate: the case is protocol-inconclusive. That is what keeps a result, a
setup verdict or a candidate-contract verdict from being derived from the wrong turn or
from an incomplete handshake.

A `result` always carries a non-empty observation. An observation the worker could not
transfer within its per-observation bound is reported as `observation_unavailable` with a
reason from a closed set, so missing evidence is never turned into a scoreable result.

A turn number is always an exact integer: `True` is not turn `1`, and neither is `"1"`,
`0` or `256`. Nothing is released, proceeded or attributed by a frame that only looks like
one, and a launch-phase failure must say `null` rather than leaving the reader to guess.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

PROTOCOL_VERSION = 1

# -- operations ------------------------------------------------------------

OP_TURN = "turn"
OP_PROCEED = "proceed"
OP_ABORT = "abort"
OP_FINISH = "finish"
OP_HELLO = "hello"
OP_OBSERVER_READY = "observer_ready"
OP_READY = "ready"
OP_TURN_READY = "turn_ready"
OP_RESULT = "result"
OP_UNAVAILABLE = "observation_unavailable"
OP_VIOLATION = "candidate_contract_violation"
OP_ERROR = "error"
OP_ABORTED = "aborted"
OP_PROTOCOL_ERROR = "protocol_error"
OP_DONE = "done"

#: The closed vocabularies a frame may draw on. Nothing else is attributable.
OUTPUT_SCHEMAS = frozenset({"outbound-message", "action-proposal", "confirmation"})
STAGES = frozenset({"setup", "import", "input", "turn", "output", "protocol"})
CODES = frozenset(
    {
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
    }
)
UNAVAILABLE_REASONS = frozenset({"observation_over_limit"})

#: The documented `TurnRequest` body. Readiness is complete only when the worker hands back
#: exactly this surface, so the checker never scores a request the worker only half built.
REQUEST_KEYS = frozenset(
    {
        "contractVersion",
        "companyId",
        "caseId",
        "messageId",
        "channel",
        "sender",
        "contentType",
        "text",
        "requestedAt",
        "actor",
        "case",
        "verification",
        "live",
        "provider",
    }
)

#: The exact keys of the observation envelope the worker sends with a `result`. The three
#: contract-covered documents are always present - carrying the value the candidate returned
#: or `null` when it returned none - so the checker validates a document instead of a key set
#: that silently changes between turns.
OBSERVATION_DOCUMENTS = ("customerMessage", "proposal", "confirmation")
OBSERVATION_KEYS = frozenset(
    {
        "kind",
        "claimKind",
        "intentKind",
        "offers",
        "reasonCode",
        "evaluatedAt",
        *OBSERVATION_DOCUMENTS,
    }
)


# -- typed frames ----------------------------------------------------------


@dataclass(frozen=True)
class Ready:
    """The worker's complete per-turn readiness: the same turn, asked for."""

    turn: int
    inbound: dict[str, Any]
    request: dict[str, Any]


@dataclass(frozen=True)
class Result:
    """One turn's observed result, attributed to that turn."""

    turn: int
    observation: dict[str, Any]
    interpreted: str | None
    interpret_calls: int


@dataclass(frozen=True)
class Unavailable:
    """Evidence that could not be transferred; undecided, never a verdict."""

    turn: int
    reason: str


@dataclass(frozen=True)
class Violation:
    """An output-contract violation raised by an approved document builder."""

    turn: int
    schema: str


@dataclass(frozen=True)
class Failure:
    """A bounded failure code from the worker, for a turn or for the launch phase."""

    turn: int | None
    stage: str
    code: str


@dataclass(frozen=True)
class Aborted:
    """The worker refused a proceeded turn instead of reporting one."""

    turn: int


# -- exact key sets --------------------------------------------------------

HELLO_KEYS = frozenset({"op", "worker"})
SINGLE_OP_KEYS = frozenset({"op"})
ANNOUNCE_KEYS = SINGLE_OP_KEYS
TURN_KEYS = frozenset({"op", "turn", "inbound"})
PROCEED_KEYS = frozenset({"op", "turn"})
READY_KEYS = frozenset({"op", "turn", "inbound", "request"})
RESULT_KEYS = frozenset({"op", "turn", "interpreted", "interpretCalls", "observation"})
UNAVAILABLE_KEYS = frozenset({"op", "turn", "reason"})
VIOLATION_KEYS = frozenset({"op", "turn", "stage", "schema"})
ERROR_KEYS = frozenset({"op", "turn", "stage", "code"})
ABORTED_KEYS = frozenset({"op", "turn"})
DONE_KEYS = SINGLE_OP_KEYS


def _exact(frame: Any, keys: frozenset[str]) -> bool:
    return isinstance(frame, dict) and set(frame) == keys


def _turn_of(frame: dict[str, Any]) -> int | None:
    value = frame.get("turn")
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if 1 <= value <= 255 else None


# -- encoders --------------------------------------------------------------


def hello(worker: str) -> dict[str, Any]:
    return {"op": OP_HELLO, "worker": worker}


def announce_ready() -> dict[str, Any]:
    return {"op": OP_READY}


def observer_ready() -> dict[str, Any]:
    return {"op": OP_OBSERVER_READY}


def turn(turn_number: int, inbound: Any) -> dict[str, Any]:
    return {"op": OP_TURN, "turn": turn_number, "inbound": inbound}


def proceed(turn_number: int) -> dict[str, Any]:
    return {"op": OP_PROCEED, "turn": turn_number}


def abort() -> dict[str, Any]:
    return {"op": OP_ABORT}


def finish() -> dict[str, Any]:
    return {"op": OP_FINISH}


def done() -> dict[str, Any]:
    return {"op": OP_DONE}


def ready(turn_number: int, inbound: Any, request: Any) -> dict[str, Any]:
    return {"op": OP_TURN_READY, "turn": turn_number, "inbound": inbound, "request": request}


def result(
    turn_number: int,
    observation: Any,
    interpreted: Any,
    interpret_calls: Any,
) -> dict[str, Any]:
    return {
        "op": OP_RESULT,
        "turn": turn_number,
        "interpreted": interpreted,
        "interpretCalls": interpret_calls,
        "observation": observation,
    }


def unavailable(turn_number: int, reason: str) -> dict[str, Any]:
    return {"op": OP_UNAVAILABLE, "turn": turn_number, "reason": reason}


def violation(turn_number: int, schema: str) -> dict[str, Any]:
    return {"op": OP_VIOLATION, "turn": turn_number, "stage": "output", "schema": schema}


def failure(stage: str, code: str, turn_number: int | None = None) -> dict[str, Any]:
    return {"op": OP_ERROR, "turn": turn_number, "stage": stage, "code": code}


def aborted(turn_number: int) -> dict[str, Any]:
    return {"op": OP_ABORTED, "turn": turn_number}


def protocol_error(code: str = "unexpected_operation") -> dict[str, Any]:
    return {"op": OP_PROTOCOL_ERROR, "code": code}


# -- readers ---------------------------------------------------------------


def parse_hello(frame: Any) -> bool:
    """The worker's first frame, sent with the listener descriptor."""

    return _exact(frame, HELLO_KEYS) and frame.get("op") == OP_HELLO and frame.get("worker") == "confined"


def parse_announcement(frame: Any) -> str | None:
    """`ready`: the worker has loaded the candidate and is waiting for a turn."""

    if _exact(frame, ANNOUNCE_KEYS) and frame.get("op") == OP_READY:
        return OP_READY
    return None


def parse_done(frame: Any) -> bool:
    """The worker's single teardown acknowledgement."""

    return _exact(frame, DONE_KEYS) and frame.get("op") == OP_DONE


def parse_release(frame: Any) -> int | None:
    """The turn number of a `turn` frame, or nothing when the frame is not one.

    The worker asks this before it builds anything, so only an exact integer turn of the
    documented shape can start work. `True`, `"1"`, `0` and an out-of-range number are all
    "not a turn", which keeps a malformed release from running as turn 1.
    """

    if not _exact(frame, TURN_KEYS) or frame.get("op") != OP_TURN:
        return None
    return _turn_of(frame)


def parse_proceed(frame: Any, turn_number: int) -> bool:
    """Whether this is the release of `turn_number` and nothing else."""

    return _exact(frame, PROCEED_KEYS) and frame.get("op") == OP_PROCEED and _turn_of(frame) == turn_number


def parse_abort(frame: Any) -> bool:
    """Whether the supervisor refused the turn instead of proceeding it."""

    return _exact(frame, SINGLE_OP_KEYS) and frame.get("op") == OP_ABORT


def parse_finish(frame: Any) -> bool:
    """Whether the supervisor has moved to teardown."""

    return _exact(frame, SINGLE_OP_KEYS) and frame.get("op") == OP_FINISH


def parse_ready(frame: Any, turn_number: int) -> Ready | None:
    """Complete, same-turn readiness, or nothing at all."""

    if not _exact(frame, READY_KEYS) or frame.get("op") != OP_TURN_READY:
        return None
    if _turn_of(frame) != turn_number:
        return None
    inbound = frame.get("inbound")
    request = frame.get("request")
    if not isinstance(inbound, dict) or not isinstance(request, dict):
        return None
    if set(request) != REQUEST_KEYS:
        return None
    return Ready(turn=turn_number, inbound=dict(inbound), request=dict(request))


def parse_terminal(frame: Any, turn_number: int) -> Result | Unavailable | Violation | Failure | Aborted | None:
    """Exactly one same-turn terminal frame, or nothing attributable."""

    if not isinstance(frame, dict):
        return None
    operation = frame.get("op")
    if operation == OP_RESULT:
        if not _exact(frame, RESULT_KEYS) or _turn_of(frame) != turn_number:
            return None
        observation = frame.get("observation")
        if not isinstance(observation, dict) or set(observation) != OBSERVATION_KEYS:
            # A partial or extended envelope is not the documented observation, so nothing
            # is scored from it. What the documents themselves hold is left to the
            # independent contract validation.
            return None
        interpreted = frame.get("interpreted")
        if interpreted is not None and not isinstance(interpreted, str):
            return None
        calls = frame.get("interpretCalls")
        if isinstance(calls, bool) or not isinstance(calls, int) or calls < 0:
            return None
        return Result(
            turn=turn_number,
            observation=dict(observation),
            interpreted=interpreted,
            interpret_calls=calls,
        )
    if operation == OP_UNAVAILABLE:
        if not _exact(frame, UNAVAILABLE_KEYS) or _turn_of(frame) != turn_number:
            return None
        reason = frame.get("reason")
        if not isinstance(reason, str) or reason not in UNAVAILABLE_REASONS:
            return None
        return Unavailable(turn=turn_number, reason=reason)
    if operation == OP_VIOLATION:
        if not _exact(frame, VIOLATION_KEYS) or _turn_of(frame) != turn_number:
            return None
        stage = frame.get("stage")
        schema = frame.get("schema")
        if not isinstance(stage, str) or stage != "output":
            return None
        if not isinstance(schema, str) or schema not in OUTPUT_SCHEMAS:
            # A schema that is not a closed-vocabulary string is unattributable rather than
            # an unhashable value the reader trips over.
            return None
        return Violation(turn=turn_number, schema=schema)
    if operation == OP_ERROR:
        if not _exact(frame, ERROR_KEYS):
            return None
        stage = frame.get("stage")
        code = frame.get("code")
        if not isinstance(stage, str) or stage not in STAGES:
            return None
        if not isinstance(code, str) or code not in CODES:
            return None
        observed = _turn_of(frame)
        if turn_number <= 0:
            # The launch phase has no turn yet, so the turn must be explicitly null: a frame
            # that names one - or leaves a value the reader cannot type - is out of sequence.
            if frame.get("turn") is not None:
                return None
        elif observed != turn_number:
            return None
        return Failure(turn=observed, stage=stage, code=code)
    if operation == OP_ABORTED:
        if not _exact(frame, ABORTED_KEYS) or _turn_of(frame) != turn_number:
            return None
        return Aborted(turn=turn_number)
    return None


def parse_launch_frame(frame: Any) -> tuple[str, Any]:
    """The launch-phase answer: `ready`, a bounded `Failure`, or nothing usable."""

    announcement = parse_announcement(frame)
    if announcement is not None:
        return ("ready", None)
    failure = parse_terminal(frame, turn_number=0)
    if isinstance(failure, Failure):
        return ("failure", failure)
    return ("unusable", None)
