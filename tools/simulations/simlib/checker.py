"""The independent checker: approved contracts and approved expectations, in memory.

The checker runs outside the sandbox on the supervisor side. It validates the approved
profile and the request the worker is about to submit *before* the candidate sees either,
then scores the returned observation against the approved catalog. It never reads candidate
source to decide what is expected, and it emits only rule identifiers and booleans - no
reply text, no prices learned at run time, no identifiers of a real ticket.

Rule identifiers are closed: `RULE_ORDER` fixes the order in which a turn's rules are
compared, so "the first rule that failed" means the same thing on every run and the
supervisor can apply the specification's precedence by position alone.

A rendered rule is a closed comparison, not a scan: the whole normalized reply must equal
one of the templates pinned here from the catalog's pairs, slots and amounts plus the
approved ai-service wording, so no amount, time or second quote can appear outside the
approved text and still pass.
"""

from __future__ import annotations

import datetime
import re
import sys
from pathlib import Path
from typing import Any

from .protocol import REQUEST_KEYS

#: A displayed amount is a whole token: a currency marker (`AUD`, `AUD $`, `$`) followed by
#: digits and at most one fractional part, with no digit or fraction allowed on either side.
#: An approved `AUD 15.00` therefore never matches the start of `AUD 15.001`, and a second
#: dollar-sign quote is an expression of its own instead of invisible text.
AMOUNT_BODY = r"\d+(?:\.\d+)?"
AMOUNT_EDGE = r"(?![0-9]|\.[0-9])"
PRICE_PATTERN = re.compile(rf"(?<![0-9A-Za-z.$])(?:AUD\s?\$?\s?|\$){AMOUNT_BODY}{AMOUNT_EDGE}")


def price_expressions(text: str) -> list[str]:
    """Every amount a customer can read, in order, each as one whole token."""
    return [match.group(0) for match in PRICE_PATTERN.finditer(text)]


def prices_match(text: str, expected: Any) -> bool:
    """The whole displayed price list equals the approved list - no more, no less."""
    return price_expressions(text) == [str(item) for item in expected or []]


#: The one action kind this boundary proposes. The approved catalog schema pins the exact
#: workflow (`update_booking`), and that workflow fronts exactly this action, so a table of
#: other workflows to actions would be coverage the catalog already provides and the run cannot
#: reach: a proposal carrying any other action is not the proposal this boundary proposes.
ACTION_KIND = "booking.update"

#: The one confirmer role a confirmation may carry. It is the literal the catalog's profile
#: shape describes a customer confirmation with, not whatever role some profile happens to
#: record, so a profile cannot widen who may confirm.
CONFIRMER_ROLE = "customer"

#: The proposal bindings a turn must have decided before it can advance case state.
PROPOSAL_BINDINGS: tuple[str, ...] = (
    "binding.proposal.action",
    "binding.proposal.workflow",
    "binding.proposal.case",
    "binding.proposal.company",
)


def contains_phrase(text: str, phrase: Any) -> bool:
    """A whole occurrence of an approved phrase, never a prefix of a longer one."""
    if not isinstance(phrase, str) or not phrase:
        return False
    return re.search(rf"(?<![0-9:A-Za-z]){re.escape(phrase)}(?![0-9:A-Za-z])", text) is not None


# -- approved rendered templates -------------------------------------------
#
# A rendered rule is not a scan over a reply: it is membership of the *whole* normalized
# reply in a closed set of templates that was pinned before the candidate ran. The catalog
# pins the pair list, the slots and the amounts; the wording around them is taken only from
# the approved ai-service lines named beside each variant below. An unrelated amount, an
# extra time or a second quote therefore cannot ride along inside a passing reply, and a
# competing quote the old token pattern could not even see has nowhere to hide.

#: `apps/ai-service/app/service.py` is the only place an options lead-in is chosen: the
#: more-than-one-match branch, the named-time-that-matched-nothing branch, the whole list,
#: and the empty default `provider.compose` falls back to when no lead-in is supplied.
OPTIONS_LEAD_INS: tuple[str, ...] = (
    "More than one time is free for that.",
    "That time isn't available.",
    "Here is what I can offer.",
    "",
)

#: `provider.py` closes the list in the deterministic draft; `replies.py` closes it in the
#: grounded fallback the service sends when that draft is discarded.
OPTIONS_CLOSINGS: tuple[str, ...] = (
    "Which one works for you?",
    "Which time works for you?",
)

#: `provider.py` composes a proposal; `replies.py`'s fallback states only the fee effect.
PROPOSAL_WORDINGS: tuple[str, ...] = (
    "I can move you to {slot}. {fee}. Say yes and I'll send it to the booking system.",
    (
        "I can move your booking to {slot}. A change fee of {fee} applies. "
        "Say yes and I'll send it to the booking system."
    ),
)

#: `replies.py` has no provider branch for a recorded confirmation, so this is its wording.
CONFIRMATION_WORDINGS: tuple[str, ...] = (
    (
        "Thanks — I've recorded your confirmation to move to {slot} with a change fee of {fee}, "
        "and I'm sending it to the booking system now. I'll confirm the new booking once the "
        "booking system reports back."
    ),
)


def _joined(items: list[str]) -> str:
    """An approved list, joined the one way the approved wording joins it."""
    if not items:
        return ""
    if len(items) == 1:
        return items[0]
    return ", ".join(items[:-1]) + f" or {items[-1]}"


def options_templates(rendered: Any) -> frozenset[str]:
    """Every options reply the approved wording can produce, already normalized."""
    rendered = rendered if isinstance(rendered, dict) else {}
    pairs = [str(item) for item in rendered.get("pairs") or []]
    if not pairs:
        return frozenset()
    listing = _joined(pairs)
    return frozenset(
        normalize_text(f"{lead} I can offer {listing}. {closing}")
        for lead in OPTIONS_LEAD_INS
        for closing in OPTIONS_CLOSINGS
    )


def _renderings(wordings: tuple[str, ...], rendered: Any) -> frozenset[str]:
    rendered = rendered if isinstance(rendered, dict) else {}
    slot = str(rendered.get("slotText") or "")
    prices = [str(item) for item in rendered.get("prices") or []]
    if not slot or not prices:
        return frozenset()
    return frozenset(
        normalize_text(wording.format(slot=slot, fee=price)) for wording in wordings for price in prices
    )


def proposal_templates(rendered: Any) -> frozenset[str]:
    """Every proposal reply the approved wording can produce, already normalized."""
    return _renderings(PROPOSAL_WORDINGS, rendered)


def confirmation_templates(rendered: Any) -> frozenset[str]:
    """Every confirmation reply the approved wording can produce, already normalized."""
    return _renderings(CONFIRMATION_WORDINGS, rendered)


#: The order the specification compares rules in: output contract, then kind and claim,
#: structured fields, bindings, then rendered checks. The output contract comes first because
#: a returned document that the approved contract rejects decides nothing else - the
#: interpretation the worker witnessed is evidence about the candidate's provider, not a
#: verdict that outranks a malformed document. Input and profile rules are decided before a
#: candidate is entered and are never mixed into a turn's first issue.
RULE_ORDER: tuple[str, ...] = (
    "contract.outbound-message",
    "contract.action-proposal",
    "contract.confirmation",
    "interpret.text",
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
    "binding.proposal.action",
    "binding.proposal.workflow",
    "binding.proposal.case",
    "binding.proposal.company",
    "binding.confirmation.digest",
    "binding.confirmation.proposal",
    "binding.confirmation.actor",
    "binding.confirmation.role",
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


def _advances(rules: dict[str, bool]) -> bool:
    """Whether a turn's proposal may become the case state the next turn compares with.

    The proposal bindings have to have been decided and to have held, and no other binding
    this turn decided may have failed: a rejected proposal is evidence about that turn, never
    context for the next one.
    """
    if not all(rules.get(rule) is True for rule in PROPOSAL_BINDINGS):
        return False
    return not any(
        value is False for rule, value in rules.items() if rule.startswith("binding.")
    )


def document_violations(registry: Any, semantic: Any, schema: str, document: Any) -> list[str]:
    """One approved document's violations: the schema first, then its semantic rules.

    The two runtimes answer two different questions, and only one of them is asked at a
    time. The schema decides whether the document is the approved shape at all. The
    semantic checks then read that shape - a confirmation nested in a proposal, a digest
    over parameters - and would raise rather than report on a document the schema has
    already rejected. A schema verdict is therefore conclusive on its own: nothing
    downstream is consulted, and a proven contract failure stays a failure instead of
    becoming an internal fault. A document the schema accepts is exactly where the
    semantic rules still have something to say, and both kinds of problem are reported
    the same way, in the one shape the callers already read.
    """

    problems = [f"schema: {problem}" for problem in registry.validate(document, schema)]
    if problems:
        return problems
    problems.extend(f"{violation.code}: {violation.message}" for violation in semantic.run_checks(schema, document))
    return problems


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
        return document_violations(self.registry, self._semantic, schema, document)


class SchemaView:
    """Schema and semantic checks for one approved schema directory."""

    def __init__(self, registry: Any, semantic: Any) -> None:
        self._registry = registry
        self._semantic = semantic

    def validate(self, document: Any, name: str) -> list[str]:
        return list(self._registry.validate(document, name))

    def violations(self, schema: str, document: Any) -> list[str]:
        return document_violations(self._registry, self._semantic, schema, document)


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
        case_id: str,
        company_id: str,
        plan_text: str,
        interpreted: Any,
        interpret_calls: Any,
    ) -> tuple[dict[str, bool], dict[str, Any]]:
        """One turn's rules and the case state it leaves behind.

        `actor_id`, `case_id` and `company_id` are the independently validated case context the
        supervisor took from the approved profile before the candidate ran. They are what a
        proposal and a confirmation are bound to; nothing here reads them back out of candidate
        output to decide what they should have been. The confirmer's role is not passed in at
        all: it is the pinned `CONFIRMER_ROLE`, so no profile can widen who may confirm.
        """
        rules: dict[str, bool] = {}
        # The text the candidate's provider was first asked to interpret, compared with the
        # exact string the operator supplied, and the count of interpretations the worker
        # witnessed. A second call cannot overwrite the first, so only exactly one expected
        # interpretation passes. It is recorded as evidence before the documents are
        # contracted, but the rule order places every returned document's contract ahead of
        # it: a malformed document is the earlier verdict.
        rules["interpret.text"] = (
            isinstance(interpreted, str) and interpreted == plan_text and interpret_calls == 1
        )
        message = observation.get("customerMessage")
        proposal = observation.get("proposal")
        confirmation = observation.get("confirmation")

        # The output contract is the first rule class the specification compares, and it is
        # asked one document at a time, in the fixed rule order, stopping at the first
        # applicable rule that fails. Each validator is asked only after the rule before it
        # has passed, so a later validator's internal fault cannot erase a contract failure
        # this turn has already proven: the known booleans are returned in rule order with
        # the case state exactly as it arrived. A turn carries exactly the documents it
        # returned - an absent optional proposal or confirmation has nothing to contract,
        # while the outbound message is required - so an approved response fails no contract
        # rule and is scored in full as before.
        rules["contract.outbound-message"] = isinstance(message, dict) and not self.contracts.violations(
            "outbound-message", message
        )
        if not rules["contract.outbound-message"]:
            return {rule: rules[rule] for rule in ordered_rules(rules)}, dict(state)
        for schema, document, rule in (
            ("action-proposal", proposal, "contract.action-proposal"),
            ("confirmation", confirmation, "contract.confirmation"),
        ):
            if document is None:
                continue
            rules[rule] = not self.contracts.violations(schema, document)
            if not rules[rule]:
                return {rule: rules[rule] for rule in ordered_rules(rules)}, dict(state)

        # Only a turn whose returned documents all passed their contracts is read for the
        # reply it shipped: the text is extracted here, after the gating, so no validator
        # downstream of a failed contract is ever asked to read a rejected document.
        text = ""
        if isinstance(message, dict):
            content = message.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                text = content["text"]

        rules["turn.kind"] = observation.get("kind") == expectation["kind"]
        rules["turn.claim"] = observation.get("claimKind") == expectation["claimKind"]
        rules["turn.intent"] = observation.get("intentKind") == expectation["intentKind"]
        claim = message.get("resolutionClaim") if isinstance(message, dict) else None
        rules["claim.matches-message"] = isinstance(claim, dict) and claim.get("kind") == observation.get("claimKind")

        kind = expectation["kind"]
        if kind == "options":
            self._score_options(expectation, observation, text, rules)
        elif kind == "proposal":
            self._score_proposal(
                expectation, proposal, confirmation, text, rules, case_id=case_id, company_id=company_id
            )
        elif kind == "confirmation_ready":
            self._score_confirmation(
                expectation,
                proposal,
                confirmation,
                text,
                state,
                requested_at,
                actor_id,
                case_id=case_id,
                company_id=company_id,
                rules=rules,
            )
        elif kind == "blocked":
            self._score_blocked(expectation, observation, text, rules)
        elif kind == "unsupported":
            self._score_unsupported(expectation, observation, text, rules)

        # Case state advances only from a proposal whose binding was decided and held. A
        # proposal for another action, workflow, case or company is not carried into the next
        # turn's confirmation comparison, so nothing can be confirmed against it.
        next_state = dict(state)
        if isinstance(proposal, dict) and _advances(rules):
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
        # The whole reply, not a scan inside it: the pairs, their order, the wording that
        # joins them, the lead-in and the closing are all pinned, so a second quote or an
        # extra time cannot sit outside the matched tokens and still pass.
        rendered = normalize_text(text)
        approved = options_templates(expectation["rendered"])
        rules["rendered.options.pairs"] = rendered in approved
        rules["rendered.options.prices"] = rendered in approved and prices_match(
            text, expectation["rendered"]["prices"]
        )

    def _score_proposal(
        self,
        expectation: dict[str, Any],
        proposal: Any,
        confirmation: Any,
        text: str,
        rules: dict[str, bool],
        *,
        case_id: str,
        company_id: str,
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
        self._bind_proposal(proposal, rules, case_id=case_id, company_id=company_id)
        rendered = expectation["rendered"]
        # The slot rule only asks whether the pinned slot wording is present, so a reply
        # that names the right slot but quotes a wrong amount still reports the earlier
        # public rendered.proposal.price issue first. The price rule keeps the closed
        # normalized whole-template membership, so nothing else can ride along in a pass.
        replied = normalize_text(text)
        approved = proposal_templates(rendered)
        rules["rendered.proposal.slot"] = contains_phrase(replied, normalize_text(rendered["slotText"]))
        rules["rendered.proposal.price"] = replied in approved and prices_match(text, rendered["prices"])

    def _bind_proposal(
        self,
        proposal: Any,
        rules: dict[str, bool],
        *,
        case_id: str,
        company_id: str,
    ) -> None:
        """The proposal is this boundary's action, on the validated case and company.

        The workflow comes from the approved catalog and the action is the one narrow constant
        this boundary fronts, so a proposal can only be the action the run was approved to
        recommend. The case and company come from the profile the supervisor validated before
        the candidate existed, never from the documents the candidate returned.
        """
        workflow = str(self.catalog.workflow)
        rules["binding.proposal.action"] = (
            isinstance(proposal, dict) and proposal.get("action") == ACTION_KIND
        )
        rules["binding.proposal.workflow"] = (
            isinstance(proposal, dict) and proposal.get("workflow") == workflow
        )
        rules["binding.proposal.case"] = (
            isinstance(proposal, dict) and bool(case_id) and proposal.get("caseId") == case_id
        )
        rules["binding.proposal.company"] = (
            isinstance(proposal, dict) and bool(company_id) and proposal.get("companyId") == company_id
        )

    def _score_confirmation(
        self,
        expectation: dict[str, Any],
        proposal: Any,
        confirmation: Any,
        text: str,
        state: dict[str, Any],
        requested_at: str,
        actor_id: str,
        *,
        case_id: str,
        company_id: str,
        rules: dict[str, bool],
    ) -> None:
        rendered = expectation["rendered"]
        # The confirmation reply is compared whole as well: the approved wording, the pinned
        # slot and the pinned change fee, with no second figure and no extra sentence.
        replied = normalize_text(text)
        approved = confirmation_templates(rendered)
        rules["rendered.confirmation.text"] = replied in approved and prices_match(text, rendered["prices"])
        # A confirmation-ready turn still carries the proposal it confirms, so that proposal
        # is bound to the same action, workflow, case and company as a fresh one.
        self._bind_proposal(proposal, rules, case_id=case_id, company_id=company_id)
        if not isinstance(confirmation, dict):
            rules["binding.confirmation.digest"] = False
            rules["binding.confirmation.proposal"] = False
            rules["binding.confirmation.actor"] = False
            rules["binding.confirmation.role"] = False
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
        # The confirmer's kind must be the exact pinned role, whatever any profile records: a
        # customer confirmation cannot be delivered by an operator, or the reverse.
        rules["binding.confirmation.role"] = confirmed_by.get("kind") == CONFIRMER_ROLE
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
