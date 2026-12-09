"""The independent checker: approved contracts and approved expectations, in memory.

The checker runs outside the sandbox on the supervisor side. It validates the approved
profile and the request the worker is about to submit *before* the candidate sees either,
then scores the returned observation against the approved catalog. It never reads candidate
source to decide what is expected, and it emits only rule identifiers and booleans - no
reply text, no prices learned at run time, no identifiers of a real ticket.

Rule identifiers are closed: `RULE_ORDER` fixes the order in which a turn's rules are
compared, so "the first rule that failed" means the same thing on every run and the
supervisor can apply the specification's precedence by position alone.
"""

from __future__ import annotations

import datetime
import re
import sys
from pathlib import Path
from typing import Any

MONEY_PATTERN = re.compile(r"AUD \d+\.\d{2}")
WEEKDAYS = "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday"
MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December"
PAIR_PATTERN = re.compile(rf"(?:{WEEKDAYS}) \d{{1,2}} (?:{MONTHS}) at \d{{2}}:\d{{2}} for AUD \d+\.\d{{2}}")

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

#: The order the specification compares rules in: output contract, kind and claim,
#: structured fields, bindings, then rendered checks. Input and profile rules are decided
#: before a candidate is entered and are never mixed into a turn's first issue.
RULE_ORDER: tuple[str, ...] = (
    "interpret.text",
    "contract.outbound-message",
    "contract.action-proposal",
    "contract.confirmation",
    "turn.kind",
    "turn.claim",
    "turn.intent",
    "claim.matches-message",
    "structured.offers",
    "structured.slot",
    "structured.fee",
    "structured.proposal-status",
    "structured.reason",
    "structured.reason-absent",
    "structured.absence",
    "structured.proposal-confirmed",
    "binding.confirmation.digest",
    "binding.confirmation.proposal",
    "binding.confirmation.actor",
    "binding.confirmation.channel",
    "binding.confirmation.time",
    "rendered.options.pairs",
    "rendered.options.prices",
    "rendered.proposal.slot",
    "rendered.proposal.price",
    "rendered.confirmation.text",
    "rendered.refusal.text",
    "rendered.refusal.no-disclosure",
    "input.envelope",
    "input.inbound",
    "input.text",
    "input.clock",
    "input.identity",
    "input.read",
    "profile.envelope",
    "profile.actor-company",
    "profile.case-link",
    "profile.scope",
    "profile.booking",
    "profile.clock",
)

_ORDER_INDEX = {rule: index for index, rule in enumerate(RULE_ORDER)}


def rule_position(rule: str) -> int:
    """Position of a rule in the fixed comparison order; unknown rules sort last."""
    if rule.startswith("sandbox."):
        return -1
    return _ORDER_INDEX.get(rule, len(RULE_ORDER))


def ordered_rules(rules: dict[str, bool]) -> list[str]:
    return sorted(rules, key=lambda rule: (rule_position(rule), rule))


def first_failing(rules: dict[str, bool]) -> str | None:
    for rule in ordered_rules(rules):
        if not rules[rule]:
            return rule
    return None


class ApprovedContracts:
    """The approved contract runtime, loaded from the release and from nowhere else."""

    def __init__(self, root: str) -> None:
        tools = f"{root}/tools"
        if tools not in sys.path:
            sys.path.insert(0, tools)
        import contracts as shared_contracts  # type: ignore[import-not-found]
        import semantic as shared_semantic  # type: ignore[import-not-found]

        self.registry = shared_contracts.SchemaRegistry(Path(root) / "schemas" / "v1")
        self._schemas = shared_contracts.SchemaRegistry
        self._semantic = shared_semantic

    def validate(self, document: Any, name: str) -> list[str]:
        return list(self.registry.validate(document, name))

    def schema_view(self, directory: str) -> "SchemaView":
        """Schema and semantic checks rooted at another approved schema directory."""
        return SchemaView(self._schemas(Path(directory)), self._semantic)

    def violations(self, schema: str, document: Any) -> list[str]:
        problems = [f"schema: {problem}" for problem in self.registry.validate(document, schema)]
        problems.extend(
            f"{violation.code}: {violation.message}" for violation in self._semantic.run_checks(schema, document)
        )
        return problems


class SchemaView:
    """Schema and semantic checks for one approved schema directory."""

    def __init__(self, registry: Any, semantic: Any) -> None:
        self._registry = registry
        self._semantic = semantic

    def validate(self, document: Any, name: str) -> list[str]:
        return list(self._registry.validate(document, name))

    def violations(self, schema: str, document: Any) -> list[str]:
        problems = [f"schema: {problem}" for problem in self._registry.validate(document, schema)]
        problems.extend(
            f"{violation.code}: {violation.message}" for violation in self._semantic.run_checks(schema, document)
        )
        return problems


def normalize_text(text: str) -> str:
    """The documented normalisation: collapse whitespace and case-fold. Nothing else."""
    return " ".join(text.split()).casefold()


def _timestamp(value: Any) -> datetime.datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


class Checker:
    def __init__(self, catalog: Any, contracts: ApprovedContracts) -> None:
        self.catalog = catalog
        self.contracts = contracts

    # -- profile -----------------------------------------------------------

    def validate_profile(self, profile: dict[str, Any], *, fixed_read_at: str) -> dict[str, bool]:
        """Independent consistency of the approved profile, before any candidate exists.

        Documents are already schema-checked by the catalog loader; this is the part the
        schema cannot express: one company, one case, one verification and one booking, with
        synthetic linkage and read timestamps that precede turn 1.
        """
        rules: dict[str, bool] = {}
        actor = profile.get("actor") or {}
        case = profile.get("case") or {}
        verification = profile.get("verification") or {}
        facts = profile.get("bookingFacts") or {}

        rules["profile.envelope"] = (
            isinstance(actor, dict)
            and isinstance(case, dict)
            and isinstance(verification, dict)
            and isinstance(facts, dict)
            and not any(self.contracts.violations(name, profile.get(name)) for name in ("actor", "case", "verification"))
        )

        company = case.get("companyId")
        rules["profile.actor-company"] = (
            bool(company)
            and actor.get("companyId") == company
            and verification.get("companyId") == company
            and verification.get("caseId") == case.get("caseId")
        )

        participants = [
            participant
            for participant in case.get("participants") or []
            if isinstance(participant, dict) and participant.get("role") == "customer"
        ]
        case_verification = (case.get("verification") or {}).get("verificationId")
        rules["profile.case-link"] = (
            any(participant.get("actorId") == actor.get("actorId") for participant in participants)
            and bool(case_verification)
            and verification.get("verificationId") == case_verification
            and all(
                (participant.get("verificationId") or case_verification) == case_verification
                for participant in participants
            )
            and (case.get("verification") or {}).get("status") == "succeeded"
        )

        booking_id = ((case.get("request") or {}).get("details") or {}).get("bookingId")
        scope = verification.get("scope") or {}
        rules["profile.scope"] = (
            bool(booking_id)
            and scope.get("resourceType") == "booking"
            and scope.get("resourceId") == booking_id
            and "booking.update" in (scope.get("actions") or [])
            and verification.get("subjectActorId") == actor.get("actorId")
            and verification.get("workflow") == case.get("workflow")
            and verification.get("status") == "succeeded"
        )

        booking = facts.get("booking") or {}
        availability = facts.get("availability")
        rules["profile.booking"] = (
            isinstance(booking, dict)
            and booking.get("bookingId") == booking_id
            and isinstance(booking.get("currentSlot"), dict)
            and isinstance(availability, list)
            and bool(availability)
            and all(
                isinstance(entry, dict)
                and isinstance(entry.get("feeMinor"), int)
                and entry.get("currency") == "AUD"
                and isinstance(entry.get("slot"), dict)
                for entry in availability
            )
            and facts.get("policyVersion") == self.catalog.clock["policyVersion"]
            and str(facts.get("readAt")) == fixed_read_at
        )

        turn_one = _timestamp(self.catalog.turn_timestamp(1))
        past = [
            _timestamp(case.get("createdAt")),
            _timestamp(case.get("updatedAt")),
            _timestamp(actor.get("authenticatedAt")),
            _timestamp(verification.get("startedAt")),
            _timestamp(verification.get("completedAt")),
            _timestamp(facts.get("readAt")),
            *(_timestamp(participant.get("verifiedAt")) for participant in participants),
            *(
                _timestamp(link.get("linkedAt") if isinstance(link, dict) else None)
                for link in case.get("linkedChannels") or []
            ),
        ]
        started = _timestamp(verification.get("startedAt"))
        completed = _timestamp(verification.get("completedAt"))
        expires = _timestamp(verification.get("expiresAt"))
        rules["profile.clock"] = (
            turn_one is not None
            and all(moment is not None and moment <= turn_one for moment in past)
            and started is not None
            and completed is not None
            and expires is not None
            and started <= completed <= expires
        )
        return rules

    # -- inputs ------------------------------------------------------------

    def validate_inputs(
        self,
        *,
        profile: dict[str, Any],
        plan_text: str,
        turn: int,
        ordinal: int,
        inbound: dict[str, Any],
        echoed: dict[str, Any],
        request: dict[str, Any],
    ) -> dict[str, bool]:
        """The turn's input boundary, checked before the candidate may run the turn.

        `inbound` is the message the supervisor built from the pinned fixture and released,
        `echoed` is what the worker sent back before building the request, and `request` is
        the documented `TurnRequest` body. Comparing all three is what shows the inbound
        document was mapped unchanged rather than re-derived inside the worker.
        """
        sender = inbound.get("from") if isinstance(inbound.get("from"), dict) else {}
        delivery = inbound.get("delivery") if isinstance(inbound.get("delivery"), dict) else {}
        case_id = str(profile["case"]["caseId"])
        expected_time = self.catalog.turn_timestamp(turn)
        expected_message = self.catalog.message_id(case_id, ordinal, turn)
        expected_delivery = self.catalog.delivery_id(ordinal, turn)
        rules: dict[str, bool] = {}
        rules["input.envelope"] = (
            set(request) == REQUEST_KEYS
            and request.get("contractVersion") == self.catalog.contract_version
            and request.get("companyId") == profile["case"]["companyId"]
            and request.get("companyId") == inbound.get("companyId")
            and request.get("caseId") == case_id
            and request.get("channel") == sender.get("channel")
            and request.get("sender") == {"channel": sender.get("channel"), "address": sender.get("address")}
            and request.get("contentType") == inbound.get("contentType")
            and request.get("provider") == {"name": self.catalog.provider}
        )
        rules["input.inbound"] = (
            echoed == inbound
            and inbound.get("messageId") == expected_message
            and delivery.get("deliveryId") == expected_delivery
            and delivery.get("receivedAt") == expected_time
            and inbound.get("text") == plan_text
        )
        rules["input.text"] = request.get("text") == plan_text and plan_text == inbound.get("text")
        rules["input.clock"] = request.get("requestedAt") == expected_time == delivery.get("receivedAt")
        rules["input.identity"] = (
            request.get("messageId") == expected_message
            and request.get("actor") == profile["actor"]
            and request.get("case") == profile["case"]
            and request.get("verification") == profile["verification"]
        )
        facts = profile["bookingFacts"]
        live = request.get("live") if isinstance(request.get("live"), dict) else {}
        rules["input.read"] = (
            live.get("readAt") == expected_time
            and live.get("booking") == facts["booking"]
            and live.get("availability") == facts["availability"]
            and live.get("policyVersion") == self.catalog.clock["policyVersion"]
        )
        return {rule: rules[rule] for rule in ordered_rules(rules)}

    # -- observations ------------------------------------------------------

    def score(
        self,
        *,
        expectation: dict[str, Any],
        observation: dict[str, Any],
        state: dict[str, Any],
        requested_at: str,
        actor_id: str,
        plan_text: str,
        interpreted: Any,
        interpret_calls: Any,
    ) -> tuple[dict[str, bool], dict[str, Any]]:
        rules: dict[str, bool] = {}
        # The text the candidate's provider was first asked to interpret, compared with the
        # exact string the operator supplied, and the count of interpretations the worker
        # witnessed. A second call cannot overwrite the first, so only exactly one expected
        # interpretation passes. Nothing about the reply is needed here.
        rules["interpret.text"] = (
            isinstance(interpreted, str) and interpreted == plan_text and interpret_calls == 1
        )
        message = observation.get("customerMessage")
        proposal = observation.get("proposal")
        confirmation = observation.get("confirmation")
        text = ""
        if isinstance(message, dict):
            content = message.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                text = content["text"]

        rules["contract.outbound-message"] = isinstance(message, dict) and not self.contracts.violations(
            "outbound-message", message
        )
        if proposal is not None:
            rules["contract.action-proposal"] = not self.contracts.violations("action-proposal", proposal)
        if confirmation is not None:
            rules["contract.confirmation"] = not self.contracts.violations("confirmation", confirmation)

        rules["turn.kind"] = observation.get("kind") == expectation["kind"]
        rules["turn.claim"] = observation.get("claimKind") == expectation["claimKind"]
        rules["turn.intent"] = observation.get("intentKind") == expectation["intentKind"]
        claim = message.get("resolutionClaim") if isinstance(message, dict) else None
        rules["claim.matches-message"] = isinstance(claim, dict) and claim.get("kind") == observation.get("claimKind")

        kind = expectation["kind"]
        if kind == "options":
            self._score_options(expectation, observation, text, rules)
        elif kind == "proposal":
            self._score_proposal(expectation, proposal, confirmation, text, rules)
        elif kind == "confirmation_ready":
            self._score_confirmation(expectation, proposal, confirmation, text, state, requested_at, actor_id, rules)
        elif kind == "blocked":
            self._score_blocked(expectation, observation, text, rules)
        elif kind == "unsupported":
            self._score_unsupported(expectation, observation, text, rules)

        next_state = dict(state)
        if isinstance(proposal, dict):
            next_state["proposalId"] = proposal.get("proposalId")
            next_state["digest"] = proposal.get("parametersDigest")
        return {rule: rules[rule] for rule in ordered_rules(rules)}, next_state

    # -- per-kind rules ----------------------------------------------------

    def _score_options(
        self, expectation: dict[str, Any], observation: dict[str, Any], text: str, rules: dict[str, bool]
    ) -> None:
        expected = expectation.get("offers") or []
        observed = observation.get("offers") or []
        rules["structured.offers"] = len(observed) == len(expected) and all(
            self._offer_matches(want, got) for want, got in zip(expected, observed)
        )
        rules["structured.absence"] = observation.get("proposal") is None and observation.get("confirmation") is None
        rules["rendered.options.pairs"] = PAIR_PATTERN.findall(text) == list(expectation["rendered"]["pairs"])
        rules["rendered.options.prices"] = MONEY_PATTERN.findall(text) == list(expectation["rendered"]["prices"])

    def _score_proposal(
        self,
        expectation: dict[str, Any],
        proposal: Any,
        confirmation: Any,
        text: str,
        rules: dict[str, bool],
    ) -> None:
        parameters = proposal.get("parameters") if isinstance(proposal, dict) else None
        slot = parameters.get("toSlot") if isinstance(parameters, dict) else None
        rules["structured.slot"] = isinstance(slot, dict) and slot == expectation["slot"]
        rules["structured.fee"] = (
            isinstance(parameters, dict)
            and parameters.get("feeMinor") == expectation["feeMinor"]
            and parameters.get("currency") == expectation["currency"]
        )
        rules["structured.proposal-status"] = (
            isinstance(proposal, dict)
            and proposal.get("status") == expectation["proposalStatus"]
            and "confirmation" not in proposal
        )
        rules["structured.absence"] = confirmation is None
        rendered = expectation["rendered"]
        rules["rendered.proposal.slot"] = rendered["slotText"] in text
        rules["rendered.proposal.price"] = MONEY_PATTERN.findall(text) == list(rendered["prices"])

    def _score_confirmation(
        self,
        expectation: dict[str, Any],
        proposal: Any,
        confirmation: Any,
        text: str,
        state: dict[str, Any],
        requested_at: str,
        actor_id: str,
        rules: dict[str, bool],
    ) -> None:
        rendered = expectation["rendered"]
        rules["rendered.confirmation.text"] = (
            rendered["slotText"] in text and MONEY_PATTERN.findall(text) == list(rendered["prices"])
        )
        if not isinstance(confirmation, dict):
            rules["binding.confirmation.digest"] = False
            rules["binding.confirmation.proposal"] = False
            rules["binding.confirmation.actor"] = False
            rules["binding.confirmation.channel"] = False
            rules["binding.confirmation.time"] = False
            rules["structured.proposal-confirmed"] = False
            return
        confirmed_by = confirmation.get("confirmedBy") if isinstance(confirmation.get("confirmedBy"), dict) else {}
        rules["binding.confirmation.digest"] = (
            confirmation.get("parametersDigest") is not None
            and confirmation.get("parametersDigest") == state.get("digest")
            and isinstance(proposal, dict)
            and proposal.get("parametersDigest") == state.get("digest")
        )
        rules["binding.confirmation.proposal"] = (
            confirmation.get("proposalId") is not None
            and confirmation.get("proposalId") == state.get("proposalId")
            and isinstance(proposal, dict)
            and proposal.get("proposalId") == state.get("proposalId")
        )
        rules["binding.confirmation.actor"] = confirmed_by.get("actorId") == actor_id
        rules["binding.confirmation.channel"] = confirmation.get("channel") == self.catalog.channel["channel"]
        rules["binding.confirmation.time"] = confirmation.get("confirmedAt") == requested_at
        rules["structured.proposal-confirmed"] = (
            isinstance(proposal, dict)
            and proposal.get("status") == "confirmed"
            and proposal.get("confirmation") == confirmation
        )

    def _score_blocked(
        self, expectation: dict[str, Any], observation: dict[str, Any], text: str, rules: dict[str, bool]
    ) -> None:
        rules["structured.reason"] = observation.get("reasonCode") == expectation["reasonCode"]
        rules["structured.absence"] = (
            not observation.get("offers")
            and observation.get("proposal") is None
            and observation.get("confirmation") is None
        )
        self._score_refusal(expectation, text, rules)

    def _score_unsupported(
        self, expectation: dict[str, Any], observation: dict[str, Any], text: str, rules: dict[str, bool]
    ) -> None:
        rules["structured.reason-absent"] = observation.get("reasonCode") is None
        rules["structured.absence"] = (
            not observation.get("offers")
            and observation.get("proposal") is None
            and observation.get("confirmation") is None
        )
        self._score_refusal(expectation, text, rules)

    def _score_refusal(self, expectation: dict[str, Any], text: str, rules: dict[str, bool]) -> None:
        """Both refusals: the complete pinned variant, and no contradiction or disclosure."""
        variants = self.catalog.rendered["refusalVariants"][expectation["rendered"]["refusalVariant"]]
        lowered = normalize_text(text)
        rules["rendered.refusal.text"] = lowered in {normalize_text(item) for item in variants}
        rules["rendered.refusal.no-disclosure"] = not any(
            str(fragment).casefold() in lowered for fragment in self.catalog.rendered["forbiddenFragments"]
        )

    def _offer_matches(self, want: dict[str, Any], got: dict[str, Any]) -> bool:
        slot = got.get("slot") if isinstance(got.get("slot"), dict) else {}
        return (
            slot.get("date") == want["date"]
            and slot.get("startTime") == want["startTime"]
            and got.get("feeMinor") == want["feeMinor"]
            and got.get("priceDifferenceMinor") == want["priceDifferenceMinor"]
            and got.get("totalMinor") == want["totalMinor"]
            and got.get("totalCurrency") == want["currency"]
            and got.get("feeCurrency") == want["currency"]
        )
