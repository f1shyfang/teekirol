"""The typed per-turn control protocol, shared by the supervisor and one worker.

Both sides of the channel build and read the same frames here, so there is exactly one
definition of what a turn handshake is. A turn is a fixed sequence and nothing else:

1. the supervisor releases turn `n` with the inbound message it built (`turn`);
2. the worker echoes that message and the documented request it built (`turn_ready`);
3. the supervisor validates the input boundary and answers `proceed` or `abort`;
4. after `proceed` the worker sends exactly one terminal frame for turn `n`: a `result`,
   a typed `observation_unavailable`, a `candidate_contract_violation`, an `error`, or
   `aborted`.

A worker that cannot build the documented request says so instead of `turn_ready`, with the
documented wire frame: a bounded `error` whose stage is `input` and whose code is
`request_not_built`. It is sent only while the supervisor is waiting for readiness - nothing was
proceeded, nothing is scored, and the turn stays attempted and undecided - and it is never a
terminal frame: the pair is refused at launch and after a `proceed` alike.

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
from typing import Any, TypedDict, cast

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

#: The closed vocabulary a builder violation may name: the three documents an output
#: contract covers. Nothing else is attributable.
OUTPUT_SCHEMAS = frozenset({"outbound-message", "action-proposal", "confirmation"})
UNAVAILABLE_REASONS = frozenset({"observation_over_limit"})

#: The one bounded failure a worker may send instead of readiness. It is the documented
#: `error` frame with this stage and this code, and it is never a terminal frame.
INPUT_STAGE = "input"
REQUEST_NOT_BUILT = "request_not_built"

#: Which stage and code may travel together, in which state, taken from the worker's actual
#: emitters rather than from a vocabulary each half happens to belong to. There is no
#: independent stage set or code set here on purpose: a word alone decides nothing, because
#: a known word in the wrong phase is still not that phase's answer - `setup` and
#: `request_not_built` are both documented values, but no worker emits that pair anywhere,
#: so a frame carrying it is a protocol fault in every state rather than a bounded failure.
#:
#: Before a turn exists, at launch: the configuration, the contract runtime, the injected
#: provider, the candidate import and the address-space bound. Each is emitted with a null
#: turn, and none of them can be attributed to a turn that has not been released.
LAUNCH_FAILURES = frozenset(
    {
        ("setup", "configuration_unreadable"),
        ("setup", "unknown_gate_mode"),
        ("setup", "contract_runtime_unavailable"),
        ("setup", "provider_not_injected"),
        ("setup", "resource_bound"),
        ("import", "candidate_import_failed"),
    }
)
#: Before readiness, for this turn only: the request the worker could not build. It is the
#: input boundary, it never decides a turn, and it is refused as a terminal frame.
READINESS_FAILURES = frozenset({(INPUT_STAGE, REQUEST_NOT_BUILT)})
#: After `proceed`, for this turn: an exception of uncertain origin raised by the candidate,
#: a request document the contracts refuse, and the harness's own projection fault. Each is
#: the one terminal the worker emits for that state; a builder violation, an unavailable
#: observation and an abort are different frames with their own readers.
TERMINAL_FAILURES = frozenset(
    {
        ("turn", "candidate_exception"),
        ("setup", "input_contract_rejected"),
        ("protocol", "unexpected_operation"),
    }
)


def failure_pair_allowed(stage: Any, code: Any, turn_number: int | None) -> bool:
    """Whether this stage/code pair belongs to the state the reader is in.

    The verdict is membership of the pair, never of each half on its own: a known stage
    with a known code from another phase is exactly the malformed frame that used to be
    read as a bounded failure. `turn_number` is `None` at launch and the released turn
    after a `proceed`.
    """

    if not isinstance(stage, str) or not isinstance(code, str):
        return False
    pairs = LAUNCH_FAILURES if turn_number is None else TERMINAL_FAILURES
    return (stage, code) in pairs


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
#: The closed fallback one projected metadata string carries when the candidate returned
#: something that is not one of its recognised strings.
UNRECOGNISED = "unrecognised"


class Slot(TypedDict):
    """One offer's slot: `null`, or exactly both of these exact strings."""

    date: str
    startTime: str


class Offer(TypedDict):
    """One projected offer. Every field is present; an absent amount is `null`, not missing."""

    slot: Slot | None
    feeMinor: int | None
    feeCurrency: str | None
    priceDifferenceMinor: int | None
    totalMinor: int | None
    totalCurrency: str | None


class UnrecognisedOffer(TypedDict):
    """The only alternative shape: the candidate value was not an offer, so none is projected."""

    shape: str


class Observation(TypedDict):
    """The one projection of a turn's result: built by the adapter, read before any scoring.

    Every field is adapter-owned. The recognised metadata is a string, with the closed
    `unrecognised` fallback; `offers` is always an actual list of the two shapes above; and
    the three contract-covered documents carry exactly what the candidate returned - present
    or invalid - so the checker still attributes an invalid document as a candidate failure
    instead of reading it as a missing one. Their inner types are deliberately not checked
    here: that is the approved contract validation's job.
    """

    kind: str
    claimKind: str
    intentKind: str
    offers: list[Offer | UnrecognisedOffer]
    reasonCode: str | None
    evaluatedAt: str | None
    customerMessage: Any
    proposal: Any
    confirmation: Any


#: The exact key sets the readers below require. Each one is the required-key set of the
#: projection type it belongs to, so every shape is declared once: a field cannot be added to
#: a typed projection and forgotten in the reader that parses it, and no second definition of
#: the same envelope can drift from the first.
SLOT_KEYS = frozenset(Slot.__required_keys__)
OFFER_KEYS = frozenset(Offer.__required_keys__)
UNRECOGNISED_OFFER_KEYS = frozenset(UnrecognisedOffer.__required_keys__)
OBSERVATION_KEYS = frozenset(Observation.__required_keys__)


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
    observation: Observation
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


@dataclass(frozen=True)
class InputNotBuilt:
    """A same-turn request the worker could not build, sent before any readiness.

    It says the input boundary was not crossed: nothing was proceeded, nothing was built and
    nothing was scored. The supervisor keeps the turn attempted and undecided.
    """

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


def input_not_built(turn_number: int) -> dict[str, Any]:
    """The one way a worker reports a request it could not build, before any `proceed`.

    It is the existing wire frame - a bounded `error` naming the input boundary - and not a new
    operation, so the channel keeps exactly the frames it already documented. Sent instead of
    readiness, it lets the supervisor keep the turn attempted, undecided and unscored.
    """

    return failure(INPUT_STAGE, REQUEST_NOT_BUILT, turn_number)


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


def parse_slot(value: Any) -> Slot | None:
    """One projected slot: `null`, or exactly both exact strings."""

    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != SLOT_KEYS:
        return None
    date = value.get("date")
    start_time = value.get("startTime")
    if not isinstance(date, str) or not isinstance(start_time, str):
        return None
    return {"date": date, "startTime": start_time}


def parse_offer(value: Any) -> Offer | UnrecognisedOffer | None:
    """One projected offer, an unrecognised-offer sentinel, or nothing attributable.

    Only the two documented shapes are offers. An amount is an exact integer, never a
    boolean and never a string, so a frame cannot smuggle a typed field through the
    projection and be scored on a value the adapter would not have produced.
    """

    if not isinstance(value, dict):
        return None
    keys = set(value)
    if keys == UNRECOGNISED_OFFER_KEYS:
        return {"shape": UNRECOGNISED} if value.get("shape") == UNRECOGNISED else None
    if keys != OFFER_KEYS:
        return None
    slot = parse_slot(value.get("slot"))
    if value.get("slot") is not None and slot is None:
        return None
    for name in ("feeMinor", "priceDifferenceMinor", "totalMinor"):
        item = value.get(name)
        if item is None:
            continue
        if isinstance(item, bool) or not isinstance(item, int):
            return None
    for name in ("feeCurrency", "totalCurrency"):
        item = value.get(name)
        if item is not None and not isinstance(item, str):
            return None
    return {
        "slot": slot,
        "feeMinor": value.get("feeMinor"),
        "feeCurrency": value.get("feeCurrency"),
        "priceDifferenceMinor": value.get("priceDifferenceMinor"),
        "totalMinor": value.get("totalMinor"),
        "totalCurrency": value.get("totalCurrency"),
    }


def parse_observation(value: Any) -> Observation | None:
    """The one projection of a result, or nothing when the envelope is not exactly it.

    The adapter-owned fields are typed here, before anything is scored: a frame that says
    `null` where the adapter always emits a list, or a boolean where it emits an integer, is
    not an observation at all, so the turn stays attempted and undecided instead of being
    scored as a candidate mismatch. The three raw documents are carried as returned.
    """

    if not isinstance(value, dict) or set(value) != OBSERVATION_KEYS:
        return None
    projection: dict[str, Any] = {}
    for name in ("kind", "claimKind", "intentKind"):
        item = value.get(name)
        if not isinstance(item, str):
            return None
        projection[name] = item
    for name in ("reasonCode", "evaluatedAt"):
        item = value.get(name)
        if item is not None and not isinstance(item, str):
            return None
        projection[name] = item
    offers = value.get("offers")
    if not isinstance(offers, list):
        return None
    projected: list[Offer | UnrecognisedOffer] = []
    for item in offers:
        offer = parse_offer(item)
        if offer is None:
            return None
        projected.append(offer)
    projection["offers"] = projected
    for name in OBSERVATION_DOCUMENTS:
        projection[name] = value.get(name)
    return cast(Observation, projection)


def parse_input_not_built(frame: Any, turn_number: int) -> InputNotBuilt | None:
    """The same-turn input-boundary failure a worker may send instead of readiness.

    Only this state accepts it, and only as the exact documented envelope: an `error` frame with
    stage `input`, code `request_not_built` and this turn - so a frame that also carries a
    message, another stage, another code or any other field is a protocol fault, not an input
    verdict. A turn that is not an exact integer is not this turn either.
    """

    if not _exact(frame, ERROR_KEYS) or frame.get("op") != OP_ERROR:
        return None
    stage = frame.get("stage")
    code = frame.get("code")
    if not isinstance(stage, str) or not isinstance(code, str):
        return None
    if (stage, code) not in READINESS_FAILURES:
        return None
    if turn_number <= 0 or _turn_of(frame) != turn_number:
        return None
    return InputNotBuilt(turn=turn_number)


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
        observation = parse_observation(frame.get("observation"))
        if observation is None:
            # A partial, extended or wrongly typed envelope is not the documented
            # observation, so nothing is scored from it and the turn stays undecided. What
            # the documents themselves hold is left to the independent contract validation.
            return None
        interpreted = frame.get("interpreted")
        if interpreted is not None and not isinstance(interpreted, str):
            return None
        calls = frame.get("interpretCalls")
        if isinstance(calls, bool) or not isinstance(calls, int) or calls < 0:
            return None
        return Result(
            turn=turn_number,
            observation=observation,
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
        if not isinstance(stage, str) or not isinstance(code, str):
            return None
        if turn_number <= 0:
            # The launch phase has no turn yet, so the turn must be explicitly null: a frame
            # that names one - or leaves a value the reader cannot type - is out of sequence.
            if frame.get("turn") is not None:
                return None
            if not failure_pair_allowed(stage, code, None):
                return None
            return Failure(turn=None, stage=stage, code=code)
        if _turn_of(frame) != turn_number:
            return None
        if not failure_pair_allowed(stage, code, turn_number):
            # The pair is not one this state emits - the pre-readiness input answer, a launch
            # code after a `proceed`, a turn code at launch - so the frame decides nothing and
            # the turn stays undecided. Reading either half on its own would settle a turn
            # from a frame no worker can send.
            return None
        return Failure(turn=turn_number, stage=stage, code=code)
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
