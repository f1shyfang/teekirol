"""The sandbox-side adapter: build the documented turn request, report bounded results.

The adapter sits between the approved supervisor and the candidate conversation service.
It builds the request the HTTP layer would build from approved profile facts, hands it to
`ConversationService.create_turn`, and reduces whatever comes back to a bounded observation
of recognised fields. It never decides a pass: that is the independent checker's job on the
other side of the channel.

The case identifier is the UUID the approved profile carries in `case.caseId`, because
that is what the service authorises the request against and what the outbound contract
requires. The catalog's human-readable case label never enters a request.

Returned documents that the approved contracts cover (`customerMessage`, `proposal`,
`confirmation`) are carried through exactly as the candidate returned them, present or
invalid. Collapsing an invalid present document to `null` would turn a proven contract
violation into a missing optional field, which is the difference between a fail and an
inconclusive row, so the raw value is preserved until the checker validates it.

An observation that cannot fit the transfer bound is reported as unavailable rather than
replaced by a stand-in document: the checker can then leave the turn undecided instead of
reading a manufactured reply as a contract failure.

The envelope itself is the protocol's typed projection. It is built to that one contract and
parsed against it here before it is sent, so the producer and the reader cannot drift apart and
a value of the wrong type is never scored as a candidate mismatch.

Nothing else may cross the channel: every other observed value is a scalar or a short
closed list. Customer-reply text does cross, because the rendered rules must be scored
against it, but it is never logged and never leaves the supervisor's memory.
"""

from __future__ import annotations

import json
from typing import Any

from . import protocol

MAX_TEXT_BYTES = 1024
OBSERVATION_BYTES = 16 * 1024
#: The contract-covered documents, always present in an observation: the protocol module owns
#: the envelope so producer and reader cannot drift apart.
RAW_DOCUMENTS = protocol.OBSERVATION_DOCUMENTS
#: The typed answer when an observation cannot be transferred inside that bound. It says the
#: evidence is unavailable; it is never a document the checker could score as a reply.
OVER_LIMIT_REASON = "observation_over_limit"


class AdapterError(RuntimeError):
    """The approved inputs could not be turned into a documented request."""


def build_request(
    *,
    profile: dict[str, Any],
    inbound: dict[str, Any],
    contract_version: str,
    provider: str,
) -> dict[str, Any]:
    """The `TurnRequest` body for one turn, mapped from the validated inbound message.

    Sender, channel, message id, text and received time are read out of the inbound document
    unchanged - its own fields, not a copy maintained here - so the text the provider
    interprets is the text the operator supplied. Every other field comes from the approved
    profile. Nothing is invented, normalized or re-derived at this seam.
    """
    if not isinstance(inbound, dict):
        raise AdapterError("the turn carries no inbound message")
    text = inbound.get("text")
    if not isinstance(text, str) or not text.strip():
        raise AdapterError("an approved turn text is blank")
    if len(text.encode("utf-8")) > MAX_TEXT_BYTES:
        raise AdapterError("an approved turn text is longer than the contract allows")
    sender = inbound.get("from")
    delivery = inbound.get("delivery")
    message_id = inbound.get("messageId")
    company_id = inbound.get("companyId")
    content_type = inbound.get("contentType")
    if not isinstance(sender, dict) or not isinstance(delivery, dict):
        raise AdapterError("the inbound message carries no sender or delivery")
    if not isinstance(message_id, str) or not message_id:
        raise AdapterError("the inbound message carries no message identifier")
    if not isinstance(company_id, str) or not company_id:
        raise AdapterError("the inbound message carries no company")
    if not isinstance(content_type, str) or not content_type:
        raise AdapterError("the inbound message carries no content type")
    requested_at = delivery.get("receivedAt")
    if not isinstance(requested_at, str) or not requested_at:
        raise AdapterError("the inbound message carries no received time")
    case_id = profile["case"].get("caseId")
    if not isinstance(case_id, str) or not case_id:
        raise AdapterError("the approved profile carries no case identifier")
    facts = dict(profile["bookingFacts"])
    facts["readAt"] = requested_at
    return {
        "contractVersion": contract_version,
        "companyId": company_id,
        "caseId": case_id,
        "messageId": message_id,
        "channel": str(sender["channel"]),
        "sender": {"channel": str(sender["channel"]), "address": str(sender["address"])},
        "contentType": content_type,
        "text": text,
        "requestedAt": requested_at,
        "actor": profile["actor"],
        "case": profile["case"],
        "verification": profile["verification"],
        "live": facts,
        "provider": {"name": provider},
    }


def _word(value: Any) -> str:
    """A projected metadata string, or the protocol's closed fallback when it is not one."""

    return value if isinstance(value, str) else protocol.UNRECOGNISED


def _text(value: Any) -> str | None:
    """A projected optional string: an exact string, or `null` - never a coerced value."""

    return value if isinstance(value, str) else None


def _amount(value: Any) -> int | None:
    """A projected integer amount. `True` is not `1`, so a boolean never becomes an amount."""

    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _slot(slot: Any) -> dict[str, Any] | None:
    """The slot the protocol projects: `null`, or exactly both of its exact strings."""

    projected = protocol.parse_slot(slot)
    return None if projected is None else dict(projected)


def _offer(offer: Any) -> dict[str, Any]:
    """One offer, reduced to the protocol's exact offer shape.

    A value that is not an offer document at all is carried as the protocol's one alternative
    shape, so the checker reads "not an offer" rather than an offer invented here.
    """
    if not isinstance(offer, dict):
        return {"shape": protocol.UNRECOGNISED}
    fee = offer.get("fee") if isinstance(offer.get("fee"), dict) else {}
    difference = offer.get("priceDifference") if isinstance(offer.get("priceDifference"), dict) else {}
    total = offer.get("totalDelta") if isinstance(offer.get("totalDelta"), dict) else {}
    projected = protocol.parse_offer(
        {
            "slot": _slot(offer.get("slot")),
            "feeMinor": _amount(fee.get("amountMinor")),
            "feeCurrency": _text(fee.get("currency")),
            "priceDifferenceMinor": _amount(difference.get("amountMinor")),
            "totalMinor": _amount(total.get("amountMinor")),
            "totalCurrency": _text(total.get("currency")),
        }
    )
    if projected is None:
        # Unreachable while this normalization and the protocol's contract agree. The closed
        # sentinel belongs to a raw entry that is not an offer at all - it is never a stand-in
        # for a malformed projection built here, because scoring that would compare the
        # candidate against a value this seam invented. A genuine bad projection is a harness
        # fault, so it is refused here and stays protocol-inconclusive instead.
        raise AdapterError("the offer is not the documented projection")
    return dict(projected)


def observe(result: Any) -> dict[str, Any]:
    """Reduce one `TurnResult` to the projection the checker scores.

    Contract-covered documents are passed through unchanged; every other value is a scalar,
    an amount or a bounded closed list, so a candidate cannot smuggle arbitrary content into
    the observation through them. The result is parsed against the protocol's projection
    before it is sent, so a typed field is exactly what both sides document.
    """
    if hasattr(result, "model_dump"):
        document = result.model_dump(mode="json")
    elif isinstance(result, dict):
        document = dict(result)
    else:
        document = {"kind": protocol.UNRECOGNISED}
    returned = document.get("offers")
    if isinstance(returned, list):
        entries = returned
    elif returned is None:
        entries = []
    else:
        # Not a list at all, so there is one value the checker can read as "not an offer".
        entries = [returned]
    intent = document.get("intent")
    reason = document.get("reason")
    observation: dict[str, Any] = {
        "kind": _word(document.get("kind")),
        "claimKind": _word(document.get("resolutionClaimKind")),
        "intentKind": _word(intent.get("kind")) if isinstance(intent, dict) else protocol.UNRECOGNISED,
        "offers": [_offer(entry) for entry in entries],
        "reasonCode": _text(reason.get("code")) if isinstance(reason, dict) else None,
        "evaluatedAt": _text(document.get("evaluatedAt")),
    }
    for name in RAW_DOCUMENTS:
        # Present whether or not the candidate returned it: a wrong document is carried as the
        # wrong document and a missing one as `null`, so the checker's contract validation
        # sees what actually came back rather than a shape invented here.
        observation[name] = document.get(name)
    projected = protocol.parse_observation(observation)
    if projected is None:
        # Built here and nowhere else, so a different projection is a harness fault, not
        # something a candidate can cause. Refuse rather than send an untyped envelope.
        raise AdapterError("the observation is not the documented projection")
    if encoded_size(projected) > OBSERVATION_BYTES:
        # Nothing about the reply is knowable from here, so the transfer says so instead of
        # substituting a document missing the very fields the checker scores. The supervisor
        # records the turn as attempted and leaves it undecided.
        return unavailable_observation()
    return dict(projected)


def unavailable_observation() -> dict[str, str]:
    """The typed local outcome when the evidence did not fit the transfer bound."""

    return {"unavailable": OVER_LIMIT_REASON}


def unavailable_reason(observation: Any) -> str | None:
    """The closed reason an observation carries as unavailable, or nothing at all."""

    if not isinstance(observation, dict) or set(observation) != {"unavailable"}:
        return None
    reason = observation.get("unavailable")
    return reason if reason == OVER_LIMIT_REASON else None


def encoded_size(observation: dict[str, Any]) -> int:
    """The bytes this observation costs on the channel.

    Measured with the serializer and separators a frame is encoded with, so a document that
    legitimately carries non-ASCII text is charged the escaped bytes the datagram really
    spends: the per-observation bound can never be cheaper than the aggregate count. Content
    the serializer cannot encode cannot travel either, so it is charged over the bound.
    """
    try:
        return len(json.dumps(observation, separators=(",", ":")).encode("utf-8"))
    except (TypeError, ValueError):
        return OBSERVATION_BYTES + 1


def reply_text(observation: dict[str, Any]) -> str | None:
    message = observation.get("customerMessage")
    if not isinstance(message, dict):
        return None
    content = message.get("content")
    if not isinstance(content, dict):
        return None
    text = content.get("text")
    return text if isinstance(text, str) else None
