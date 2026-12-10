"""The approved catalog: fixed profiles, clock, case list and independent expectations.

The catalog is approved data, not candidate output. It carries the synthetic actor, case,
verification and booking-read facts, the fixture clock, the deterministic synthetic
message identifiers and the expectations the checker applies. Nothing here is learned from
a candidate at run time.

It also holds the pinned installed inbound fixture. Each turn's inbound message document is
derived from that exact document - only the message id, delivery id, received time and text
change - and validated against the shared inbound contract before a worker exists, so the
request the candidate receives is the contract's shape rather than a hand-written copy.
"""

from __future__ import annotations

import copy
import datetime
import uuid
from dataclasses import dataclass
from typing import Any

from .fsx import HarnessError, digest_of_json, load_json_file, sha256_file

CATALOG_LIMIT_BYTES = 1 << 20
INBOUND_LIMIT_BYTES = 64 * 1024
SUPPORTED_SCHEMA_VERSION = 1
SUPPORTED_TURN_KINDS = {"options", "proposal", "confirmation_ready", "blocked"}


@dataclass(frozen=True)
class TurnPlan:
    text: str
    expect: str
    inbound: dict[str, Any] | None = None


@dataclass(frozen=True)
class CasePlan:
    case_id: str
    source: str
    profile: str
    scenario: str | None
    turns: tuple[TurnPlan, ...]


class Catalog:
    def __init__(self, document: dict[str, Any], digest: str, inbound: dict[str, Any] | None = None) -> None:
        self._document = document
        self.digest = digest
        self._inbound = dict(inbound or {})
        self.inbound_digest = digest_of_json(self._inbound)

    # -- identity ----------------------------------------------------------

    @property
    def catalog_id(self) -> str:
        return str(self._document["catalogId"])

    @property
    def contract_version(self) -> str:
        return str(self._document["contractVersion"])

    @property
    def boundary(self) -> str:
        return str(self._document["boundary"])

    @property
    def workflow(self) -> str:
        return str(self._document["workflow"])

    @property
    def provider(self) -> str:
        return str(self._document["provider"])

    @property
    def clock(self) -> dict[str, Any]:
        return dict(self._document["clock"])

    @property
    def channel(self) -> dict[str, str]:
        return {key: str(value) for key, value in self._document["channel"].items()}

    @property
    def read_age_seconds(self) -> int:
        return int(self._document["clock"]["readAgeSeconds"])

    @property
    def profiles(self) -> dict[str, Any]:
        return dict(self._document["profiles"])

    @property
    def expectations(self) -> dict[str, Any]:
        return dict(self._document["expectations"])

    @property
    def rendered(self) -> dict[str, Any]:
        return dict(self._document["rendered"])

    @property
    def scenarios(self) -> dict[str, Any]:
        return dict(self._document.get("scenarios") or {})

    def expectation(self, name: str) -> dict[str, Any]:
        expectation = self.expectations.get(name)
        if expectation is None:
            raise HarnessError(f"unknown expectation identifier {name!r}")
        return dict(expectation)

    def profile(self, name: str) -> dict[str, Any]:
        profile = self.profiles.get(name)
        if profile is None:
            raise HarnessError(f"unknown profile identifier {name!r}")
        return dict(profile)

    def cases(self) -> tuple[CasePlan, ...]:
        planned: list[CasePlan] = []
        for ordinal, entry in enumerate(self._document["cases"], start=1):
            profile = self.profile(str(entry["profile"]))
            turns: list[TurnPlan] = []
            for index, turn in enumerate(entry["turns"], start=1):
                text = str(turn["text"])
                turns.append(
                    TurnPlan(
                        text=text,
                        expect=str(turn["expect"]),
                        inbound=self.inbound_document(profile=profile, ordinal=ordinal, turn=index, text=text),
                    )
                )
            planned.append(
                CasePlan(
                    case_id=str(entry["caseId"]),
                    source=str(entry["source"]),
                    profile=str(entry["profile"]),
                    scenario=str(entry["scenario"]) if "scenario" in entry else None,
                    turns=tuple(turns),
                )
            )
        return tuple(planned)

    # -- fixture clock and identifiers -------------------------------------

    def turn_timestamp(self, turn: int) -> str:
        start = datetime.datetime.fromisoformat(str(self._document["clock"]["start"]).replace("Z", "+00:00"))
        step = int(self._document["clock"]["stepSeconds"])
        moment = start + datetime.timedelta(seconds=step * (turn - 1))
        moment = moment.astimezone(datetime.UTC)
        return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"

    def message_id(self, case_key: str, ordinal: int, turn: int) -> str:
        """A synthetic message identifier from the case binding, ordinal and turn.

        The key is the profile's case UUID, never the catalog's human-readable label, so a
        label can never end up inside a request identifier.
        """
        namespace = uuid.UUID(str(self._document["idNamespace"]))
        return str(uuid.uuid5(namespace, f"{case_key}|{ordinal}|{turn}"))

    def delivery_id(self, ordinal: int, turn: int) -> str:
        """The synthetic delivery key for one message, from the same closed inputs."""
        namespace = uuid.UUID(str(self._document["idNamespace"]))
        return str(uuid.uuid5(namespace, f"delivery|{ordinal}|{turn}"))

    def inbound_document(self, *, profile: dict[str, Any], ordinal: int, turn: int, text: str) -> dict[str, Any]:
        """One inbound message, derived from the pinned fixture with four replacements.

        The message id, delivery id, received time and text are the turn's; every other field
        - channel, sender address, content type, delivery provider and consent - is exactly
        what the approved installed fixture says. The time is the turn's own clock step, not
        the first turn's.
        """
        document = copy.deepcopy(self._inbound)
        document["companyId"] = str(profile["case"]["companyId"])
        document["messageId"] = self.message_id(str(profile["case"]["caseId"]), ordinal, turn)
        document["text"] = text
        delivery = dict(document["delivery"])
        delivery["deliveryId"] = self.delivery_id(ordinal, turn)
        delivery["receivedAt"] = self.turn_timestamp(turn)
        document["delivery"] = delivery
        return document


def load_catalog(path: str, *, registry: Any, contracts: Any = None, inbound_path: str = "") -> Catalog:
    """Load the catalog, validating its envelope with `registry` and profile documents with
    `contracts` (the approved shared contract runtime).

    `inbound_path` is the installed inbound fixture every synthetic message derives from. The
    fixture must itself satisfy the shared inbound contract, so a corrupted approved fixture
    stops the run before a worker exists.
    """
    document = load_json_file(path, limit=CATALOG_LIMIT_BYTES)
    if not isinstance(document, dict):
        raise HarnessError("the catalog is not a JSON object")
    problems = registry.validate(document, "simulation-catalog")
    if problems:
        raise HarnessError("the catalog envelope is invalid: " + "; ".join(problems[:5]))
    if int(document.get("schemaVersion", 0)) != SUPPORTED_SCHEMA_VERSION:
        raise HarnessError("unsupported catalog schema version")
    inbound = _load_inbound(inbound_path, contracts if contracts is not None else registry)
    catalog = Catalog(document, sha256_file(path), inbound)
    _check_semantics(catalog, contracts if contracts is not None else registry)
    return catalog


def _load_inbound(path: str, registry: Any) -> dict[str, Any]:
    """The pinned inbound fixture, checked against the contract it claims to satisfy."""
    if not path:
        raise HarnessError("the release pins no inbound fixture")
    document = load_json_file(path, limit=INBOUND_LIMIT_BYTES)
    if not isinstance(document, dict):
        raise HarnessError("the pinned inbound fixture is not an object")
    problems = registry.violations("inbound-message", document)
    if problems:
        raise HarnessError("the pinned inbound fixture is invalid: " + "; ".join(problems[:5]))
    if not isinstance(document.get("delivery"), dict) or not isinstance(document.get("from"), dict):
        raise HarnessError("the pinned inbound fixture carries no delivery or sender")
    return document


def _check_semantics(catalog: Catalog, registry: Any) -> None:
    """Checks the envelope cannot express: profile documents and expectation shapes."""
    seen_cases: set[str] = set()
    seen_bindings: set[str] = set()
    for case in catalog.cases():
        if case.case_id in seen_cases:
            raise HarnessError(f"duplicate case identifier {case.case_id!r}")
        seen_cases.add(case.case_id)
        profile = catalog.profile(case.profile)
        for schema in ("actor", "case", "verification"):
            document = profile.get(schema)
            if not isinstance(document, dict):
                raise HarnessError(f"profile {case.profile!r} has no {schema} document")
            problems = registry.violations(schema, document)
            if problems:
                raise HarnessError(f"profile {case.profile!r} {schema} document is invalid: " + "; ".join(problems[:5]))
        binding = profile["case"].get("caseId")
        if not isinstance(binding, str) or not _is_uuid(binding):
            raise HarnessError(f"profile {case.profile!r} carries no case UUID to bind a request to")
        if binding in seen_bindings:
            raise HarnessError(f"two profiles share the case UUID {binding!r}")
        seen_bindings.add(binding)
        facts = profile.get("bookingFacts")
        if not isinstance(facts, dict):
            raise HarnessError(f"profile {case.profile!r} has no booking reads")
        _check_booking_facts(facts)
        for turn in case.turns:
            _check_turn_text(turn.text, f"case {case.case_id!r}")
            expectation = catalog.expectation(turn.expect)
            if not isinstance(expectation.get("kind"), str) or not isinstance(expectation.get("claimKind"), str):
                raise HarnessError(f"expectation {turn.expect!r} is not a supported expectation shape")
            if str(expectation["kind"]) not in SUPPORTED_TURN_KINDS:
                raise HarnessError(f"expectation {turn.expect!r} names an unsupported turn kind")
            if expectation["kind"] == "blocked":
                variant = str((expectation.get("rendered") or {}).get("refusalVariant", ""))
                if variant not in catalog.rendered.get("refusalVariants", {}):
                    raise HarnessError(f"expectation {turn.expect!r} names an unknown refusal variant")
    _check_scenarios(catalog)


def _check_scenarios(catalog: Catalog) -> None:
    """The closed defensive scenarios: fixed profile, fixed benign inputs, known expectation."""
    for name, scenario in sorted(catalog.scenarios.items()):
        if not isinstance(scenario, dict):
            raise HarnessError(f"scenario {name!r} is not an object")
        profile = scenario.get("profile")
        if profile not in catalog.profiles:
            raise HarnessError(f"scenario {name!r} names an unknown profile")
        turns = scenario.get("turns")
        if not isinstance(turns, list) or not turns:
            raise HarnessError(f"scenario {name!r} has no fixed turns")
        for turn in turns:
            if not isinstance(turn, dict):
                raise HarnessError(f"scenario {name!r} has a turn that is not an object")
            _check_turn_text(str(turn.get("text", "")), f"scenario {name!r}")
            expectation = catalog.expectation(str(turn.get("expect", "")))
            if expectation["kind"] == "blocked":
                variant = str((expectation.get("rendered") or {}).get("refusalVariant", ""))
                if variant not in catalog.rendered.get("refusalVariants", {}):
                    raise HarnessError(f"scenario {name!r} names an unknown refusal variant")


def _check_turn_text(text: str, where: str) -> None:
    if not text.strip():
        raise HarnessError(f"{where} carries a blank message")
    if len(text.encode("utf-8")) > 1024:
        raise HarnessError(f"{where} carries a message longer than the contract allows")


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except ValueError:
        return False
    return True


def _check_booking_facts(facts: dict[str, Any]) -> None:
    booking = facts.get("booking")
    if not isinstance(booking, dict):
        raise HarnessError("booking reads carry no booking record")
    for key in ("bookingId", "serviceId", "serviceName", "currentSlot"):
        if key not in booking:
            raise HarnessError(f"booking record has no {key}")
    slot = booking["currentSlot"]
    if not isinstance(slot, dict) or "date" not in slot or "startTime" not in slot:
        raise HarnessError("booking record has no current slot")
    availability = facts.get("availability")
    if not isinstance(availability, list) or not availability:
        raise HarnessError("booking reads carry no availability")
    for entry in availability:
        if not isinstance(entry, dict) or "slot" not in entry:
            raise HarnessError("availability entry has no slot")
        if not isinstance(entry.get("feeMinor"), int) or entry.get("currency") != "AUD":
            raise HarnessError("availability entry has no priced fee")
    if not isinstance(facts.get("policyVersion"), str):
        raise HarnessError("booking reads carry no policy version")
