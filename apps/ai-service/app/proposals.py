"""Action proposals and confirmations, built with the shared contract rules.

The proposal is the only place an action becomes concrete: a typed `booking.update` with
the exact parameters the customer would confirm, digested with the shared canonical JSON
so TypeScript and Python agree on what was confirmed. A confirmation is only built when
the customer's own words are affirmative *and* the parameters are still the ones the live
read quotes; a changed fee or a lost slot produces a new proposal instead.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any

from .contracts import ContractRuntime
from .models import LiveBookingFacts, Money, Offer, Slot

PROPOSAL_NAMESPACE = uuid.UUID("c1b6f7d2-5e64-4f6a-8b3c-2d9e0a1b7c55")


def booking_parameters(facts: LiveBookingFacts, offer: Offer) -> dict[str, Any]:
    """The parameters of a booking change, in the shape the shared fixtures use."""
    parameters: dict[str, Any] = {
        "bookingId": facts.booking.bookingId,
        "serviceId": facts.booking.serviceId,
        "fromSlot": {"date": facts.booking.currentSlot.date, "startTime": facts.booking.currentSlot.startTime},
        "toSlot": {"date": offer.slot.date, "startTime": offer.slot.startTime},
        "feeMinor": offer.fee.amountMinor,
        "currency": offer.fee.currency,
    }
    if offer.priceDifference.amountMinor:
        parameters["priceDifferenceMinor"] = offer.priceDifference.amountMinor
    return parameters


def proposal_id_for(
    case_id: str, parameters: Mapping[str, Any], runtime: ContractRuntime, *, message_id: str | None = None
) -> str:
    """A retried message reuses its proposal ID, even when the same slot was quoted before."""
    digest = runtime.parameters_digest(parameters)
    key = f"{case_id}|{digest}"
    if message_id is not None:
        key = f"{key}|{message_id}"
    return str(uuid.uuid5(PROPOSAL_NAMESPACE, key))


def build_proposal(
    runtime: ContractRuntime,
    *,
    case_id: str,
    company_id: str,
    parameters: Mapping[str, Any],
    proposed_at: str,
    proposal_id: str | None = None,
) -> dict[str, Any]:
    document = {
        "contractVersion": runtime.contract_version,
        "proposalId": proposal_id or proposal_id_for(case_id, parameters, runtime),
        "caseId": case_id,
        "companyId": company_id,
        "workflow": "update_booking",
        "action": "booking.update",
        "proposedBy": {"kind": "ai"},
        "proposedAt": proposed_at,
        "parameters": dict(parameters),
        "parametersDigest": runtime.parameters_digest(parameters),
        "status": "awaiting_confirmation",
    }
    return runtime.require("action-proposal", document)


def superseded_proposal(
    runtime: ContractRuntime,
    proposal: Mapping[str, Any],
    *,
    status: str = "superseded",
) -> dict[str, Any]:
    """Drop any confirmation: a superseded or rejected proposal must not carry one."""
    document = {key: value for key, value in proposal.items() if key != "confirmation"}
    document["status"] = status
    return runtime.require("action-proposal", document)


def parameters_match(
    runtime: ContractRuntime,
    proposal: Mapping[str, Any],
    parameters: Mapping[str, Any],
) -> bool:
    return proposal.get("parametersDigest") == runtime.parameters_digest(parameters)


def proposal_slot(proposal: Mapping[str, Any]) -> Slot | None:
    to_slot = (proposal.get("parameters") or {}).get("toSlot")
    if not isinstance(to_slot, Mapping):
        return None
    try:
        return Slot(date=str(to_slot["date"]), startTime=str(to_slot["startTime"]))
    except (KeyError, ValueError):
        return None


def proposal_fee(proposal: Mapping[str, Any]) -> Money | None:
    parameters = proposal.get("parameters") or {}
    fee = parameters.get("feeMinor")
    currency = parameters.get("currency")
    if not isinstance(fee, int) or not isinstance(currency, str):
        return None
    return Money(amountMinor=fee, currency=currency)


def build_confirmation(
    runtime: ContractRuntime,
    *,
    proposal: Mapping[str, Any],
    actor_id: str,
    channel: str,
    confirmed_at: str,
    material_effects: list[str],
) -> dict[str, Any]:
    """The customer's confirmation, bound to the proposal's current parameters."""
    document = {
        "contractVersion": runtime.contract_version,
        "confirmationId": str(uuid.uuid5(PROPOSAL_NAMESPACE, f"confirmation|{proposal['proposalId']}")),
        "proposalId": proposal["proposalId"],
        "parametersDigest": proposal["parametersDigest"],
        "confirmedBy": {"actorId": actor_id, "kind": "customer"},
        "confirmedAt": confirmed_at,
        "channel": channel,
        "materialEffects": material_effects[:10],
    }
    return runtime.require("confirmation", document)


def confirmed_proposal(
    runtime: ContractRuntime,
    *,
    proposal: Mapping[str, Any],
    confirmation: Mapping[str, Any],
) -> dict[str, Any]:
    document = dict(proposal)
    document["status"] = "confirmed"
    document["confirmation"] = dict(confirmation)
    return runtime.require("action-proposal", document)
