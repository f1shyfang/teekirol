"""Customer replies, grounded in verified results.

A reply makes a claim (`resolutionClaim`) and the claim is derived from what a backend
reported, never from what a model wrote:

| Verified result | Claim | Wording |
|---|---|---|
| a read of the booking record | `answer_from_record` | answers from the record and its `readAt` |
| `operation.status = confirmed` with a reference | `action_confirmed` | reads the new slot back with the reference |
| `pending` / `in_flight` | `pending_update` (`backend_pending`) | submitted, not done yet |
| `unknown` / `timeout_after_write` | `pending_update` (`outcome_unknown`) | being checked, not retried |
| `rejected` / `failed` | `next_step` | refused, nothing changed |
| awaiting approval, denial, handoff, unsupported | `next_step` | what happens next, no success |

A provider draft is only used when every reference and figure in it is one the service
holds; otherwise the draft is discarded and recorded, and the grounded fallback is sent.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from .contracts import ContractRuntime, ContractViolation
from .models import Grounding, LiveBookingFacts, Money, Offer
from .offers import format_money, format_slot
from .proposals import proposal_fee, proposal_slot
from .provider import (
    REFERENCE_PATTERN,
    UUID_PATTERN,
    ModelProvider,
    ReplyRequest,
)

REFERENCE_PATTERNS = (UUID_PATTERN, REFERENCE_PATTERN)


class UngroundedReply(RuntimeError):
    """A draft asserted something the service cannot verify."""


@dataclass(frozen=True)
class ReplyDraft:
    kind: str
    text: str
    claim: dict[str, Any]
    grounding: Grounding
    facts: dict[str, Any] = field(default_factory=dict)


def references_in(text: str) -> set[str]:
    found: set[str] = set()
    for pattern in REFERENCE_PATTERNS:
        found.update(match.group(0) for match in pattern.finditer(text))
    return found


def assert_grounded(
    text: str,
    *,
    allowed_references: Iterable[str] = (),
    required_fragments: Iterable[str] = (),
) -> None:
    """Reject a reply that cites a reference or a fact the service does not hold."""
    allowed = set(allowed_references)
    invented = sorted(references_in(text) - allowed)
    if invented:
        raise UngroundedReply(f"the reply cites {', '.join(invented)}, which no verified result contains")
    missing = [fragment for fragment in required_fragments if fragment and fragment not in text]
    if missing:
        raise UngroundedReply(f"the reply omits {', '.join(missing)}, which the result requires")


def claim_answered(facts: LiveBookingFacts) -> dict[str, Any]:
    return {"kind": "answer_from_record", "sourceRecord": facts.sourceRecord, "readAt": facts.readAt}


def claim_confirmed(operation: Mapping[str, Any]) -> dict[str, Any]:
    reference = operation.get("externalReference")
    if operation.get("status") != "confirmed" or not reference:
        raise ContractViolation(
            "outbound-message",
            ["an action_confirmed reply requires a confirmed operation with the backend reference"],
        )
    return {"kind": "action_confirmed", "operationId": operation["operationId"], "externalReference": reference}


def claim_pending(operation: Mapping[str, Any], reason: str) -> dict[str, Any]:
    return {"kind": "pending_update", "operationId": operation["operationId"], "reason": reason}


def claim_next_step(summary: str) -> dict[str, Any]:
    return {"kind": "next_step", "summary": summary[:500]}


def outbound_message(
    runtime: ContractRuntime,
    *,
    message_id: str,
    company_id: str,
    case_id: str,
    channel: str,
    address: str,
    created_at: str,
    text: str,
    claim: Mapping[str, Any],
    content_kind: str = "text",
    in_reply_to: str | None = None,
) -> dict[str, Any]:
    document: dict[str, Any] = {
        "contractVersion": runtime.contract_version,
        "messageId": message_id,
        "companyId": company_id,
        "caseId": case_id,
        "to": {"channel": channel, "address": address},
        "createdAt": created_at,
        "status": "queued",
        "content": {"kind": content_kind, "text": text},
        "resolutionClaim": dict(claim),
    }
    if in_reply_to:
        document["inReplyToMessageId"] = in_reply_to
    return runtime.require("outbound-message", document)


def compose(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    kind: str,
    facts: dict[str, Any],
    fallback_text: str,
    allowed_references: Iterable[str],
    required_fragments: Iterable[str] = (),
    channel: str,
) -> tuple[str, Grounding]:
    """Use the provider's phrasing only when it stays inside the verified facts."""
    allowed = tuple(allowed_references)
    required = tuple(required_fragments)
    assert_grounded(fallback_text, allowed_references=allowed, required_fragments=required)
    request = ReplyRequest(
        kind=kind,
        facts=facts,
        fallback_text=fallback_text,
        channel=channel,
        required_references=allowed,
        allowed_references=allowed,
    )
    try:
        draft = provider.compose(request)
    except UngroundedReply:
        raise
    except Exception as error:  # noqa: BLE001 - a provider is untrusted input, not a dependency
        return fallback_text, Grounding(provider=provider.name, providerDraftUsed=False, rejectedDrafts=[str(error)])
    try:
        assert_grounded(draft, allowed_references=allowed, required_fragments=required)
    except UngroundedReply as error:
        return fallback_text, Grounding(
            provider=provider.name, providerDraftUsed=False, rejectedDrafts=[str(error)]
        )
    return draft, Grounding(provider=provider.name, providerDraftUsed=True)


def options_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    offers: list[Offer],
    channel: str,
    lead_in: str,
) -> tuple[str, Grounding]:
    # Each option is quoted with the price of choosing it, so a fee difference between
    # two times is visible instead of averaged away.
    priced = [f"{format_slot(offer.slot)} for {format_money(offer.totalDelta)}" for offer in offers]
    listing = priced[0] if len(priced) == 1 else ", ".join(priced[:-1]) + f" or {priced[-1]}"
    fallback = f"{lead_in} I can offer {listing}. Which time works for you?"
    facts = {
        "offerTexts": priced,
        "alternativeTexts": priced,
        "feeText": ", ".join(sorted({format_money(offer.totalDelta) for offer in offers})),
        "leadIn": lead_in,
    }
    return compose(
        runtime,
        provider,
        kind="options",
        facts=facts,
        fallback_text=fallback,
        allowed_references=(),
        required_fragments=(lead_in,),
        channel=channel,
    )


def proposal_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    offer: Offer,
    channel: str,
    changed_from: Money | None = None,
) -> tuple[str, Grounding]:
    slot_text = format_slot(offer.slot)
    fee_text = format_money(offer.totalDelta)
    effects = " ".join(offer.materialEffects)
    if changed_from is not None and changed_from.amountMinor != offer.totalDelta.amountMinor:
        fallback = (
            f"The price for {slot_text} has changed from {format_money(changed_from)} to {fee_text}. "
            f"Your earlier confirmation no longer applies. {effects} "
            "Would you like me to go ahead at the new price?"
        )
        kind = "changed_price"
        facts = {
            "slotText": slot_text,
            "feeText": fee_text,
            "previousFeeText": format_money(changed_from),
        }
    else:
        fallback = (
            f"I can move your booking to {slot_text}. {effects} "
            "Say yes and I'll send it to the booking system."
        )
        kind = "proposal"
        facts = {"slotText": slot_text, "feeText": fee_text}
    required = (fee_text,) if changed_from is None else (fee_text, format_money(changed_from))
    return compose(
        runtime,
        provider,
        kind=kind,
        facts=facts,
        fallback_text=fallback,
        allowed_references=(),
        required_fragments=required,
        channel=channel,
    )


def confirmation_ready_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    offer: Offer,
    channel: str,
) -> tuple[str, Grounding]:
    slot_text = format_slot(offer.slot)
    fee_text = format_money(offer.totalDelta)
    fallback = (
        f"Thanks — I've recorded your confirmation to move to {slot_text} with a change fee of "
        f"{fee_text}, and I'm sending it to the booking system now. I'll confirm the new booking "
        "once the booking system reports back."
    )
    return compose(
        runtime,
        provider,
        kind="confirmation_ready",
        facts={"slotText": slot_text, "feeText": fee_text},
        fallback_text=fallback,
        allowed_references=(),
        channel=channel,
    )


def operation_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    operation: Mapping[str, Any],
    proposal: Mapping[str, Any] | None,
    channel: str,
) -> ReplyDraft:
    """The reply a verified operation status supports, and nothing more."""
    slot = proposal_slot(proposal) if proposal else None
    slot_text = format_slot(slot) if slot else "the requested time"
    fee = proposal_fee(proposal)
    fee_text = format_money(fee) if fee else ""
    status = operation.get("status")
    reference = operation.get("externalReference")
    status_detail = operation.get("statusDetail")

    if status == "confirmed":
        claim = claim_confirmed(operation)
        fallback = f"Your booking is moved to {slot_text}. The booking reference is {reference}."
        text, grounding = compose(
            runtime,
            provider,
            kind="confirmed",
            facts={"slotText": slot_text, "referenceText": str(reference), "feeText": fee_text},
            fallback_text=fallback,
            allowed_references=(str(reference),),
            required_fragments=(str(reference), slot_text),
            channel=channel,
        )
        return ReplyDraft("reply", text, claim, grounding, {"status": status})

    if status == "unknown" or status_detail == "timeout_after_write":
        claim = claim_pending(operation, "outcome_unknown")
        fallback = (
            f"I'm checking with the booking system whether the change to {slot_text} went through. "
            "I have not sent it again, and I'll confirm as soon as the booking system reports the outcome."
        )
        text, grounding = compose(
            runtime,
            provider,
            kind="unknown_outcome",
            facts={"slotText": slot_text},
            fallback_text=fallback,
            allowed_references=(),
            required_fragments=("checking",),
            channel=channel,
        )
        return ReplyDraft("reply", text, claim, grounding, {"status": status})

    if status in {"pending", "in_flight"}:
        if status_detail == "awaiting_approval":
            claim = claim_next_step(
                f"The change to {slot_text} is waiting for approval from our team. Nothing has changed yet."
            )
            text, grounding = compose(
                runtime,
                provider,
                kind="awaiting_approval",
                facts={"slotText": slot_text},
                fallback_text=claim["summary"],
                allowed_references=(),
                channel=channel,
            )
            return ReplyDraft("reply", text, claim, grounding, {"status": status})
        claim = claim_pending(operation, "backend_pending")
        fallback = (
            f"I've submitted the change to {slot_text}. The booking system has not finished confirming it, "
            "so it is not done yet. I'll update you as soon as it confirms."
        )
        text, grounding = compose(
            runtime,
            provider,
            kind="pending",
            facts={"slotText": slot_text},
            fallback_text=fallback,
            allowed_references=(),
            required_fragments=("not done yet",),
            channel=channel,
        )
        return ReplyDraft("reply", text, claim, grounding, {"status": status})

    summary = (
        f"The booking system did not accept the change to {slot_text}. Nothing has changed on your booking. "
        "I can look for another time if you like."
    )
    claim = claim_next_step(summary)
    text, grounding = compose(
        runtime,
        provider,
        kind="rejected",
        facts={"slotText": slot_text},
        fallback_text=summary,
        allowed_references=(),
        channel=channel,
    )
    return ReplyDraft("reply", text, claim, grounding, {"status": str(status)})


def read_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    facts: LiveBookingFacts,
    channel: str,
) -> ReplyDraft:
    slot_text = format_slot(facts.booking.currentSlot)
    fallback = f"Your booking is {slot_text} for {facts.booking.serviceName}."
    text, grounding = compose(
        runtime,
        provider,
        kind="answer",
        facts={"slotText": slot_text, "serviceName": facts.booking.serviceName, "answerText": fallback},
        fallback_text=fallback,
        allowed_references=(),
        required_fragments=(facts.booking.serviceName,),
        channel=channel,
    )
    return ReplyDraft("reply", text, claim_answered(facts), grounding, {"status": "ok"})


def policy_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    decision: Mapping[str, Any],
    approval: Mapping[str, Any] | None,
    proposal: Mapping[str, Any] | None,
    channel: str,
) -> ReplyDraft:
    slot = proposal_slot(proposal) if proposal else None
    slot_text = format_slot(slot) if slot else "the requested change"
    outcome = decision.get("outcome")
    if outcome == "require_approval" and (approval is None or approval.get("status") != "approved"):
        summary = (
            f"The change to {slot_text} needs approval from our team before it is applied. "
            "Nothing has changed on your booking yet."
        )
    elif outcome == "deny":
        summary = f"Company policy does not allow the change to {slot_text}. Nothing has changed on your booking."
    elif outcome == "review":
        summary = (
            f"The change to {slot_text} needs a check by our team before it can go ahead. "
            "Nothing has changed on your booking yet."
        )
    elif outcome == "allow":
        summary = (
            f"The change to {slot_text} is allowed by policy. It has not been applied yet; "
            "I'll confirm as soon as the booking system reports back."
        )
    else:
        summary = f"No policy outcome is recorded for the change to {slot_text}, so nothing has been applied."
    claim = claim_next_step(summary)
    text, grounding = compose(
        runtime,
        provider,
        kind="policy",
        facts={"slotText": slot_text},
        fallback_text=summary,
        allowed_references=(),
        channel=channel,
    )
    return ReplyDraft("reply", text, claim, grounding, {"status": "policy"})


def handoff_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    reason: str,
    channel: str,
) -> ReplyDraft:
    summary = (
        "I'm passing this to a team member who can help. They will have your request and what I have "
        "checked so far, and I will keep the case open."
    )
    claim = claim_next_step(summary)
    text, grounding = compose(
        runtime,
        provider,
        kind="handoff",
        facts={"reason": reason},
        fallback_text=summary,
        allowed_references=(),
        channel=channel,
    )
    return ReplyDraft("handoff", text, claim, grounding, {"reason": reason})


def blocked_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    summary: str,
    channel: str,
) -> ReplyDraft:
    claim = claim_next_step(summary)
    text, grounding = compose(
        runtime,
        provider,
        kind="blocked",
        facts={},
        fallback_text=summary,
        allowed_references=(),
        channel=channel,
    )
    return ReplyDraft("blocked", text, claim, grounding, {})


def unsupported_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    channel: str,
) -> ReplyDraft:
    summary = (
        "I can help you move, check or change this booking. I can't do that in this conversation, "
        "and nothing has been changed. I can pass your request to a team member if you'd like."
    )
    claim = claim_next_step(summary)
    text, grounding = compose(
        runtime,
        provider,
        kind="unsupported",
        facts={},
        fallback_text=summary,
        allowed_references=(),
        channel=channel,
    )
    return ReplyDraft("unsupported", text, claim, grounding, {})


def clarification_reply(
    runtime: ContractRuntime,
    provider: ModelProvider,
    *,
    question: str,
    channel: str,
) -> ReplyDraft:
    claim = claim_next_step(question)
    text, grounding = compose(
        runtime,
        provider,
        kind="clarification",
        facts={},
        fallback_text=question,
        allowed_references=(),
        channel=channel,
    )
    return ReplyDraft("clarification", text, claim, grounding, {})
