"""The concierge conversation service.

One turn is: accept authorized context, interpret, decide what may be offered or proposed,
and answer from verified facts. In order:

1. documents are validated against the shared schemas;
2. the context guard refuses a turn that is not authorised (wrong company, paused
   automation, unverified identity, missing or expired verification, a reference the case
   does not cover);
3. a provider interprets the text into typed intent;
4. the router either asks, presents offers with their fees, builds a typed proposal,
   records an explicit confirmation, or answers from a verified read or execution result;
5. every customer reply is an `outbound-message` document whose `resolutionClaim` matches
   the evidence.

A write is never executed here. The confirmation this service records is what execution
(assignment E) uses, and the service only reports an outcome once E or the orchestrator
reports a verified result.
"""

from __future__ import annotations

import datetime
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from . import authority, replies
from .candidates import screen_candidate
from .contracts import ContractRuntime
from .models import (
    LiveBookingFacts,
    Offer,
    Reason,
    ResultsSubmission,
    TurnRequest,
    TurnResult,
)
from .offers import format_slot, match_offers, material_effects, offers_from_facts
from .proposals import (
    booking_parameters,
    build_confirmation,
    build_proposal,
    confirmed_proposal,
    parameters_match,
    proposal_fee,
    proposal_id_for,
    proposal_slot,
    superseded_proposal,
)
from .provider import (
    InterpretationRequest,
    ModelProvider,
    resolve_provider,
)
from .replies import ReplyDraft
from .results import ResultError, VerifiedOutcome, normalize, primary
from .store import ConversationStore, StoredTurn

DEFAULT_MAX_READ_AGE_SECONDS = 600

class GuardFailure(Exception):
    """The turn cannot be answered from the authorised context."""

    def __init__(self, code: str, detail: str, summary: str, kind: str = "blocked") -> None:
        self.code = code
        self.detail = detail
        self.summary = summary
        self.kind = kind
        super().__init__(f"{code}: {detail}")


@dataclass(frozen=True)
class AuthorizedContext:
    company_id: str
    actor: Mapping[str, Any]
    case: Mapping[str, Any]
    verification: Mapping[str, Any] | None
    proposal: Mapping[str, Any] | None
    operations: tuple[Mapping[str, Any], ...]
    booking_id: str | None
    live: LiveBookingFacts | None
    now: str
    provider_name: str
    handled_references: frozenset[str]


def parse_timestamp(value: str) -> datetime.datetime:
    return datetime.datetime.fromisoformat(value)


class ConversationService:
    def __init__(
        self,
        runtime: ContractRuntime,
        *,
        store: ConversationStore | None = None,
        provider_resolver: Callable[[str | None], ModelProvider] = resolve_provider,
        max_read_age_seconds: int = DEFAULT_MAX_READ_AGE_SECONDS,
        company_id: str | None = None,
    ) -> None:
        self.runtime = runtime
        self.store = store or ConversationStore()
        self._resolve_provider = provider_resolver
        self.max_read_age_seconds = max_read_age_seconds
        self.company_id = company_id

    # -- public API --------------------------------------------------------

    def create_turn(self, request: TurnRequest) -> TurnResult:
        provider = self._resolve_provider(request.provider.name if request.provider else None)
        try:
            context = self._authorize_turn(request)
        except GuardFailure as failure:
            # The context itself is not authorised, so no intent is read from it and no
            # fact is looked at. The refused turn is still recorded for the case history.
            return self._refused_turn(request, provider, failure)

        interpretation = provider.interpret(
            InterpretationRequest(
                text=request.text,
                channel=request.channel,
                requested_at=context.now,
                offered_slots=tuple(offer.model_dump() for offer in self._presented_offers(context)),
                availability=(
                    tuple(entry.model_dump() for entry in context.live.availability) if context.live else ()
                ),
                known_references=tuple(sorted(context.handled_references)),
            )
        )

        reason = None
        try:
            self._authorize_references(interpretation.references, context)
            draft, kind, proposal, confirmation, offers = self._route(request, context, provider, interpretation)
        except GuardFailure as failure:
            draft, kind, proposal, confirmation, offers = self._blocked(failure, request, context, provider)
            reason = Reason(code=failure.code, detail=failure.detail)

        return self._finish_turn(
            request,
            context,
            provider,
            kind=kind,
            draft=draft,
            proposal=proposal,
            confirmation=confirmation,
            offers=offers,
            intent=interpretation,
            reason=reason,
        )

    def _refused_turn(
        self, request: TurnRequest, provider: ModelProvider, failure: GuardFailure
    ) -> TurnResult:
        if failure.kind == "clarification":
            draft = replies.clarification_reply(
                self.runtime, provider, question=failure.summary, channel=request.channel
            )
        else:
            draft = replies.blocked_reply(
                self.runtime, provider, summary=failure.summary, channel=request.channel
            )
        verdict = screen_candidate(draft.text)
        message = (
            None
            if not verdict.ok
            else replies.outbound_message(
                self.runtime,
                message_id=str(uuid.uuid4()),
                company_id=request.companyId,
                case_id=request.caseId,
                channel=request.channel,
                address=request.sender.address,
                created_at=request.requestedAt,
                text=verdict.text,
                claim=draft.claim,
                in_reply_to=request.messageId,
            )
        )
        result = TurnResult(
            turnId=str(uuid.uuid4()),
            caseId=request.caseId,
            kind=failure.kind if verdict.ok else "blocked",
            evaluatedAt=request.requestedAt,
            intent={"kind": "not_interpreted", "note": failure.code},
            customerMessage=message,
            reason=Reason(
                code=failure.code if verdict.ok else str(verdict.code),
                detail=failure.detail if verdict.ok else "the generated reply was withheld",
            ),
            resolutionClaimKind=str(draft.claim["kind"]) if verdict.ok else "none",
            grounding=draft.grounding,
        )
        self.store.save_turn(result, company_id=request.companyId)
        return result

    def submit_results(
        self, company_id: str | None, turn_id: str, submission: ResultsSubmission
    ) -> TurnResult:
        """Record results for one turn, inside the company the caller was authorised for.

        The results endpoint is the same trust boundary as `/v1/turns`: an id alone is not a
        scope, so a turn that belongs to another company is simply not found.
        """
        stored = self.store.get_turn(company_id, turn_id)
        if stored is None:
            raise KeyError(turn_id)
        # Everything below is scoped to the company the turn was stored under, which is the
        # authenticated company whenever one was authenticated.
        scope_id = stored.company_id
        proposal = self.store.latest_proposal(scope_id, stored.case_id) or stored.result.proposal
        outcomes = normalize(self.runtime, submission, submission.observedAt)
        for outcome in outcomes:
            self._require_outcome_for_case(outcome, stored.case_id)
        chosen = primary(outcomes)

        provider = self._resolve_provider(stored.result.grounding.provider)
        channel, address = self._reply_destination(stored, submission)
        draft = self._outcome_reply(chosen, proposal, provider, channel)
        # The results reply is generated text too: it is screened before it is cached.
        verdict = screen_candidate(draft.text)
        if not verdict.ok:
            result = TurnResult(
                turnId=stored.turn_id,
                caseId=stored.case_id,
                kind="blocked",
                evaluatedAt=submission.observedAt,
                intent=stored.result.intent,
                customerMessage=None,
                proposal=proposal,
                reason=Reason(code=str(verdict.code), detail="the generated reply was withheld"),
                resolutionClaimKind="none",
                grounding=draft.grounding,
            )
            self.store.record_outcomes(scope_id, turn_id, [self._outcome_record(chosen)])
            return result
        message = replies.outbound_message(
            self.runtime,
            message_id=str(uuid.uuid4()),
            company_id=str((stored.result.customerMessage or {}).get("companyId", "")),
            case_id=stored.case_id,
            channel=channel,
            address=address,
            created_at=submission.observedAt,
            text=verdict.text,
            claim=draft.claim,
            content_kind="readback" if draft.claim["kind"] == "action_confirmed" else "text",
        )
        result = TurnResult(
            turnId=stored.turn_id,
            caseId=stored.case_id,
            kind="reply",
            evaluatedAt=submission.observedAt,
            intent=stored.result.intent,
            customerMessage=message,
            proposal=proposal,
            reason=None,
            resolutionClaimKind=str(draft.claim["kind"]),
            grounding=draft.grounding,
        )
        self.store.record_outcomes(scope_id, turn_id, [self._outcome_record(chosen)])
        self.store.record_reply(scope_id, turn_id, message)
        return result

    def get_turn(self, company_id: str | None, turn_id: str) -> StoredTurn:
        stored = self.store.get_turn(company_id, turn_id)
        if stored is None:
            raise KeyError(turn_id)
        return stored

    # -- authorization -----------------------------------------------------

    def _authorize_turn(self, request: TurnRequest) -> AuthorizedContext:
        runtime = self.runtime
        actor = runtime.require("actor", request.actor)
        service_case = runtime.require("case", request.case)
        verification = (
            runtime.require("verification", request.verification) if request.verification is not None else None
        )
        proposal = (
            runtime.require("action-proposal", request.proposal) if request.proposal is not None else None
        )
        for operation in request.operations:
            runtime.require("operation", operation)
        if request.handoff is not None:
            runtime.require("handoff", request.handoff)

        if self.company_id is not None and request.companyId != self.company_id:
            raise GuardFailure(
                "company_mismatch",
                "the request names a company this service is not configured for",
                "I can't help with that request here. A team member will follow up.",
            )
        for label, value in (
            ("actor", actor),
            ("case", service_case),
            ("verification", verification),
            ("proposal", proposal),
        ):
            if value is not None and value.get("companyId") != request.companyId:
                raise GuardFailure(
                    "company_mismatch",
                    f"the {label} belongs to another company",
                    "I can't help with that request here. A team member will follow up.",
                )
        if service_case.get("caseId") != request.caseId:
            raise GuardFailure(
                "case_mismatch",
                "the case document is not the case named in the request",
                "I can't match that request to this conversation. A team member will follow up.",
            )
        if proposal is not None and proposal.get("caseId") != request.caseId:
            raise GuardFailure(
                "case_mismatch",
                "the proposal belongs to another case",
                "I can't match that request to this conversation. A team member will follow up.",
            )
        if authority.case_is_automation_paused(service_case, request.handoff):
            raise GuardFailure(
                "automation_paused",
                "an operator owns the case, so automated replies and writes are paused",
                "A team member is handling this request and will continue from here. I won't change anything.",
            )
        if not authority.is_identity_established(actor):
            raise GuardFailure(
                "identity_not_established",
                f"the actor identity assurance is {actor.get('identityAssurance')!r}",
                "Before I can look at the booking, I need to verify who I'm speaking with. "
                "I haven't changed anything.",
            )
        participant_actors = {
            participant.get("actorId")
            for participant in service_case.get("participants", [])
            if participant.get("role") == "customer"
        }
        if actor.get("actorId") not in participant_actors:
            raise GuardFailure(
                "actor_not_on_case",
                "the actor is not a verified participant of this case",
                "I can't confirm that this conversation is authorised for this request. "
                "I haven't changed anything; a team member can help.",
            )

        booking_id = self._booking_id(service_case)
        live = request.live
        if live is not None:
            if booking_id is not None and live.booking.bookingId != booking_id:
                raise GuardFailure(
                    "reference_not_authorized",
                    "the live booking read is for a booking this case does not authorise",
                    "I can only see the booking on this request, so I can't use that other booking. "
                    "Nothing has been changed.",
                )
            if booking_id is None:
                booking_id = live.booking.bookingId

        handled = self._handled_references(actor, service_case, proposal, request.operations, live)
        return AuthorizedContext(
            company_id=request.companyId,
            actor=actor,
            case=service_case,
            verification=verification,
            proposal=proposal,
            operations=tuple(request.operations),
            booking_id=booking_id,
            live=live,
            now=request.requestedAt,
            provider_name=request.provider.name if request.provider else "deterministic",
            handled_references=handled,
        )

    def _require_booking(self, context: AuthorizedContext) -> str:
        if context.booking_id is None:
            raise GuardFailure(
                "missing_booking_reference",
                "the case does not identify the booking under discussion",
                "I can help with that. Which booking is it? I haven't changed anything.",
                kind="clarification",
            )
        return context.booking_id

    def _require_write(self, context: AuthorizedContext) -> None:
        booking_id = self._require_booking(context)
        if not authority.has_authority_for_case(context.actor, "booking", booking_id, str(context.case["caseId"]), "write"):
            raise GuardFailure(
                "authority_missing",
                "the actor may not change this booking",
                "You can ask about this booking, but changing it needs to be done by someone authorised on the "
                "account. I haven't changed anything.",
            )
        verification = context.verification
        case_verification = (context.case.get("verification") or {}).get("verificationId")
        if verification is None:
            raise GuardFailure(
                "verification_required",
                "no scoped verification was supplied for a write",
                "Before I can change the booking I need to verify you for this booking. "
                "Nothing has been changed yet.",
            )
        if case_verification is not None and verification.get("verificationId") != case_verification:
            raise GuardFailure(
                "verification_required",
                "the verification does not belong to this case",
                "Before I can change the booking I need to verify you again for this booking. "
                "Nothing has been changed yet.",
            )
        if not authority.verification_covers(verification, "booking", booking_id):
            raise GuardFailure(
                "verification_required",
                "the verification was scoped to a different booking",
                "The verification for this request does not cover this booking, so I can't change it. "
                "Nothing has been changed.",
            )
        if not authority.verification_authorizes(verification, context.now, "booking.update"):
            raise GuardFailure(
                "verification_expired",
                f"the verification is {verification.get('status')} at {context.now}",
                "The verification for this request has expired or not succeeded, so I can't change the booking. "
                "Nothing has been changed.",
            )

    def _authorize_references(self, references: tuple[str, ...], context: AuthorizedContext) -> None:
        unknown = sorted(set(references) - context.handled_references)
        if unknown:
            raise GuardFailure(
                "reference_not_authorized",
                f"the message cites {', '.join(unknown)}, which this case does not authorise",
                "I can only see the booking on this request, so I can't use the details you mentioned. "
                "Nothing has been changed.",
            )

    def _require_fresh_read(self, context: AuthorizedContext) -> LiveBookingFacts:
        """A write needs a read taken now, not one quoted earlier in the conversation."""
        if context.live is None:
            raise GuardFailure(
                "fresh_read_required",
                "no live booking read was supplied for this turn",
                "Let me re-check the booking before I change anything. Nothing has been changed yet.",
                kind="clarification",
            )
        read_at = parse_timestamp(context.live.readAt)
        now = parse_timestamp(context.now)
        age = (now - read_at).total_seconds()
        if age < -60 or age > self.max_read_age_seconds:
            raise GuardFailure(
                "stale_read",
                f"the booking read is {int(age)}s old at {context.now}",
                "I need to check the booking again before I change anything. Nothing has been changed yet.",
                kind="clarification",
            )
        return context.live

    # -- routing -----------------------------------------------------------

    def _route(
        self,
        request: TurnRequest,
        context: AuthorizedContext,
        provider: ModelProvider,
        interpretation: Any,
    ) -> tuple[ReplyDraft, str, dict | None, dict | None, list[Offer]]:
        service_case = context.case
        case_status = service_case.get("status")
        if case_status in {"closed", "resolved"}:
            raise GuardFailure(
                "case_closed",
                f"the case is {case_status}",
                "This request is already closed, so I won't change anything. A team member can reopen it if "
                "something is still wrong.",
                kind="blocked",
            )

        if interpretation.intent.value == "request_handoff":
            draft = replies.handoff_reply(
                self.runtime, provider, reason="customer_requested_handoff", channel=request.channel
            )
            return draft, "handoff", None, None, []

        if interpretation.declined:
            current = self._current_proposal(context)
            rejected = None
            if current is not None and current.get("status") == "awaiting_confirmation":
                rejected = superseded_proposal(self.runtime, current, status="rejected")
            draft = replies.clarification_reply(
                self.runtime,
                provider,
                question="No problem — nothing has been changed. What day or time would you like instead?",
                channel=request.channel,
            )
            return draft, "clarification", rejected, None, []

        if interpretation.intent.value == "unsupported":
            draft = replies.unsupported_reply(self.runtime, provider, channel=request.channel)
            return draft, "unsupported", None, None, []

        if interpretation.intent.value == "booking_status":
            live = context.live
            if live is None:
                raise GuardFailure(
                    "fresh_read_required",
                    "no booking read was supplied for the answer",
                    "Let me look at the booking record before I answer. I haven't changed anything.",
                    kind="clarification",
                )
            draft = replies.read_reply(self.runtime, provider, facts=live, channel=request.channel)
            return draft, "reply", None, None, []

        # update_booking
        if interpretation.slot_hint is None:
            current = self._current_proposal(context)
            if interpretation.affirmation and current is not None:
                if current.get("status") == "confirmed":
                    return self._already_confirmed_flow(request, context, provider, current)
                if current.get("status") == "awaiting_confirmation":
                    return self._confirmation_flow(request, context, provider, current)
            if interpretation.affirmation:
                raise GuardFailure(
                    "no_pending_proposal",
                    "the customer affirmed but no proposal is awaiting confirmation",
                    "I don't have a change waiting for your confirmation. What would you like to change? "
                    "Nothing has been changed.",
                    kind="clarification",
                )
            live = context.live
            if live is None:
                raise GuardFailure(
                    "fresh_read_required",
                    "no booking read was supplied to quote times",
                    "Let me check the booking and the available times first. Nothing has been changed yet.",
                    kind="clarification",
                )
            offers = offers_from_facts(live)
            if not offers:
                raise GuardFailure(
                    "no_availability",
                    "the live read returned no available times",
                    "There are no times available to move to right now. Nothing has been changed. "
                    "I can pass this to a team member.",
                    kind="clarification",
                )
            draft = self._options_draft(provider, offers, request.channel, lead_in="Here is what I can offer.")
            return draft, "options", None, None, offers

        # A concrete slot was named, with or without an affirmation. A named slot always
        # means "these parameters", so a pending confirmation cannot ride along with it.
        live = context.live
        if live is None:
            raise GuardFailure(
                "fresh_read_required",
                "no booking read was supplied to quote the named time",
                "Let me check whether that time is free before I change anything. Nothing has been changed yet.",
                kind="clarification",
            )
        offers = offers_from_facts(live)
        match = match_offers(offers, interpretation.slot_hint)
        if not offers:
            raise GuardFailure(
                "no_availability",
                "the live read returned no available times",
                "There are no times available to move to right now. Nothing has been changed. "
                "I can pass this to a team member.",
                kind="clarification",
            )
        if not match.matched:
            lead_in = "That time isn't available." if interpretation.slot_hint else "Here is what I can offer."
            draft = self._options_draft(provider, list(match.available), request.channel, lead_in=lead_in)
            return draft, "options", None, None, list(match.available)
        if match.ambiguous:
            draft = self._options_draft(
                provider, list(match.matched), request.channel, lead_in="More than one time is free for that."
            )
            return draft, "options", None, None, list(match.matched)

        offer = match.matched[0]
        current = self._current_proposal(context)
        if (
            interpretation.affirmation
            and current is not None
            and proposal_slot(current) == offer.slot
        ):
            if current.get("status") == "confirmed":
                return self._already_confirmed_flow(request, context, provider, current)
            if current.get("status") == "awaiting_confirmation":
                return self._confirmation_flow(request, context, provider, current)
        return self._proposal_flow(request, context, provider, offer, current)

    def _already_confirmed_flow(
        self,
        request: TurnRequest,
        context: AuthorizedContext,
        provider: ModelProvider,
        current: Mapping[str, Any],
    ) -> tuple[ReplyDraft, str, dict | None, dict | None, list[Offer]]:
        """One confirmation, one write: repeat affirmation reports the same operation."""
        operation = next(
            (
                item
                for item in context.operations
                if item.get("proposalId") == current.get("proposalId")
            ),
            None,
        )
        slot = proposal_slot(current)
        slot_text = format_slot(slot) if slot else "the requested change"
        if operation is not None:
            draft = replies.operation_reply(
                self.runtime, provider, operation=operation, proposal=current, channel=request.channel
            )
            return draft, draft.kind, None, None, []
        summary = (
            f"You have already confirmed the change to {slot_text}, and it is with the booking system. "
            "I won't submit it again. I'll confirm as soon as the booking system reports back."
        )
        draft = replies.blocked_reply(self.runtime, provider, summary=summary, channel=request.channel)
        return draft, "reply", None, None, []

    def _proposal_flow(
        self,
        request: TurnRequest,
        context: AuthorizedContext,
        provider: ModelProvider,
        offer: Offer,
        current: Mapping[str, Any] | None,
    ) -> tuple[ReplyDraft, str, dict | None, dict | None, list[Offer]]:
        self._require_write(context)
        live = self._require_fresh_read(context)
        offer = self._offer_with_effects(offer, live)
        parameters = booking_parameters(live, offer)
        if current is not None and parameters_match(self.runtime, current, parameters):
            if current.get("status") == "confirmed":
                return self._already_confirmed_flow(request, context, provider, current)
            if current.get("status") == "awaiting_confirmation":
                proposal = dict(current)
            else:
                proposal = self._new_proposal(request, context, parameters)
        else:
            proposal = self._new_proposal(request, context, parameters)

        changed_from = None
        previous = current or self.store.latest_proposal(
            context.company_id, str(context.case["caseId"])
        )
        if previous is not None:
            previous_slot = proposal_slot(previous)
            previous_fee = proposal_fee(previous)
            if previous_slot == offer.slot and previous_fee is not None and not parameters_match(
                self.runtime, previous, parameters
            ):
                changed_from = previous_fee

        text, grounding = replies.proposal_reply(
            self.runtime, provider, offer=offer, channel=request.channel, changed_from=changed_from
        )
        draft = ReplyDraft(
            kind="proposal", text=text, claim=replies.claim_next_step(text), grounding=grounding
        )
        return draft, "proposal", proposal, None, [offer]

    def _new_proposal(
        self, request: TurnRequest, context: AuthorizedContext, parameters: Mapping[str, Any]
    ) -> dict[str, Any]:
        return build_proposal(
            self.runtime,
            case_id=str(context.case["caseId"]),
            company_id=str(context.case["companyId"]),
            parameters=parameters,
            proposed_at=context.now,
            proposal_id=proposal_id_for(request.caseId, parameters, self.runtime, message_id=request.messageId),
        )

    def _confirmation_flow(
        self,
        request: TurnRequest,
        context: AuthorizedContext,
        provider: ModelProvider,
        current: Mapping[str, Any],
    ) -> tuple[ReplyDraft, str, dict | None, dict | None, list[Offer]]:
        self._require_write(context)
        live = self._require_fresh_read(context)
        slot = proposal_slot(current)
        if slot is None:
            raise GuardFailure(
                "proposal_unreadable",
                "the pending proposal has no destination slot",
                "I need to rebuild that change before I can confirm it. Nothing has been changed yet.",
                kind="clarification",
            )
        offers = offers_from_facts(live)
        matching = next((offer for offer in offers if offer.slot == slot), None)
        if matching is None:
            expired = superseded_proposal(self.runtime, current, status="expired")
            if offers:
                draft = self._options_draft(
                    provider,
                    offers,
                    request.channel,
                    lead_in=f"{format_slot(slot)} is no longer available.",
                )
                return draft, "options", expired, None, offers
            draft = replies.clarification_reply(
                self.runtime,
                provider,
                question=f"{format_slot(slot)} is no longer available, so nothing has been booked. "
                "I can pass this to a team member.",
                channel=request.channel,
            )
            return draft, "clarification", expired, None, []

        matching = self._offer_with_effects(matching, live)
        parameters = booking_parameters(live, matching)
        if not parameters_match(self.runtime, current, parameters):
            # The fee, slot or service changed since the customer confirmed: any earlier
            # confirmation is void and the customer has to confirm the new parameters.
            replacement = self._new_proposal(request, context, parameters)
            text, grounding = replies.proposal_reply(
                self.runtime,
                provider,
                offer=matching,
                channel=request.channel,
                changed_from=proposal_fee(current),
            )
            draft = ReplyDraft(
                kind="proposal",
                text=text,
                claim=replies.claim_next_step(text),
                grounding=grounding,
            )
            return draft, "proposal", replacement, None, [matching]

        confirmation = build_confirmation(
            self.runtime,
            proposal=current,
            actor_id=str(context.actor["actorId"]),
            channel=request.channel,
            confirmed_at=context.now,
            material_effects=list(matching.materialEffects),
        )
        confirmed = confirmed_proposal(self.runtime, proposal=current, confirmation=confirmation)
        text, grounding = replies.confirmation_ready_reply(
            self.runtime, provider, offer=matching, channel=request.channel
        )
        draft = ReplyDraft(kind="confirmation_ready", text=text, claim={"kind": "none"}, grounding=grounding)
        return draft, "confirmation_ready", confirmed, confirmation, [matching]

    def _options_draft(
        self,
        provider: ModelProvider,
        offers: list[Offer],
        channel: str,
        *,
        lead_in: str,
    ) -> ReplyDraft:
        text, grounding = replies.options_reply(
            self.runtime, provider, offers=offers, channel=channel, lead_in=lead_in
        )
        return ReplyDraft(kind="options", text=text, claim=replies.claim_next_step(text), grounding=grounding)

    def _blocked(
        self,
        failure: GuardFailure,
        request: TurnRequest,
        context: AuthorizedContext,
        provider: ModelProvider,
    ) -> tuple[ReplyDraft, str, dict | None, dict | None, list[Offer]]:
        if failure.kind == "clarification":
            draft = replies.clarification_reply(
                self.runtime, provider, question=failure.summary, channel=request.channel
            )
            return draft, "clarification", None, None, []
        draft = replies.blocked_reply(
            self.runtime, provider, summary=failure.summary, channel=request.channel
        )
        return draft, failure.kind, None, None, []

    # -- results -----------------------------------------------------------

    def _outcome_reply(
        self,
        outcome: VerifiedOutcome,
        proposal: Mapping[str, Any] | None,
        provider: ModelProvider,
        channel: str,
    ) -> ReplyDraft:
        if outcome.kind == "operation":
            return replies.operation_reply(
                self.runtime, provider, operation=outcome.document, proposal=proposal, channel=channel
            )
        if outcome.kind == "connector_response":
            # A connector response is settled evidence for one operation key. The reply
            # still cites the operation the orchestrator claimed, not the raw response.
            operation = {
                "operationId": outcome.operation_id,
                "status": outcome.status,
                "statusDetail": (
                    "timeout_after_write" if outcome.status == "unknown" else "dispatched"
                ),
                "externalReference": outcome.reference,
            }
            return replies.operation_reply(
                self.runtime, provider, operation=operation, proposal=proposal, channel=channel
            )
        if outcome.kind == "booking_read":
            assert outcome.facts is not None
            return replies.read_reply(self.runtime, provider, facts=outcome.facts, channel=channel)
        if outcome.kind == "policy_decision":
            return replies.policy_reply(
                self.runtime,
                provider,
                decision=outcome.document,
                approval=outcome.approval,
                proposal=proposal,
                channel=channel,
            )
        raise ResultError("unsupported_result_kind", f"result kind {outcome.kind!r} cannot be answered")

    def _require_outcome_for_case(self, outcome: VerifiedOutcome, case_id: str) -> None:
        if outcome.case_id is not None and outcome.case_id != case_id:
            raise ResultError(
                "case_mismatch", "the result belongs to another case and cannot answer for this one"
            )
        document = outcome.document
        document_case = document.get("caseId")
        if document_case is not None and document_case != case_id:
            raise ResultError(
                "case_mismatch", "the result belongs to another case and cannot answer for this one"
            )

    def _outcome_record(self, outcome: VerifiedOutcome) -> dict[str, Any]:
        return {
            "kind": outcome.kind,
            "status": outcome.status,
            "operationId": outcome.operation_id,
            "reference": outcome.reference,
            "observedAt": outcome.observed_at,
        }

    def _reply_destination(
        self, stored: StoredTurn, submission: ResultsSubmission
    ) -> tuple[str, str]:
        if submission.channel is not None and submission.sender is not None:
            return submission.channel, submission.sender.address
        message = stored.result.customerMessage
        if message and message.get("to"):
            return str(message["to"]["channel"]), str(message["to"]["address"])
        raise ResultError(
            "missing_destination",
            "the turn has no reply destination; pass channel and sender with the results",
        )

    # -- helpers -----------------------------------------------------------

    def _finish_turn(
        self,
        request: TurnRequest,
        context: AuthorizedContext,
        provider: ModelProvider,
        *,
        kind: str,
        draft: ReplyDraft,
        proposal: Mapping[str, Any] | None,
        confirmation: Mapping[str, Any] | None,
        offers: list[Offer],
        intent: Any,
        reason: Reason | None = None,
    ) -> TurnResult:
        # The model's prose is a candidate. It is screened before it is cached here or returned
        # to the composition root, and a readback whose text had to be masked is withheld
        # rather than left asserting a confirmation it no longer words.
        verdict = screen_candidate(draft.text)
        withheld = verdict.ok and verdict.redacted and draft.claim["kind"] == "action_confirmed"
        if not verdict.ok:
            withheld_code = verdict.code
        elif withheld:
            withheld_code = "redaction_changed_meaning"
        else:
            withheld_code = None
        message = (
            None
            if withheld_code is not None
            else replies.outbound_message(
                self.runtime,
                message_id=str(uuid.uuid4()),
                company_id=request.companyId,
                case_id=request.caseId,
                channel=request.channel,
                address=request.sender.address,
                created_at=context.now,
                text=verdict.text,
                claim=draft.claim,
                content_kind="readback" if draft.claim["kind"] == "action_confirmed" else "text",
                in_reply_to=request.messageId,
            )
        )
        result = TurnResult(
            turnId=str(uuid.uuid4()),
            caseId=request.caseId,
            kind=kind if withheld_code is None else "blocked",
            evaluatedAt=context.now,
            intent=self._intent_summary(intent),
            customerMessage=message,
            offers=offers,
            proposal=proposal if proposal is not None else None,
            confirmation=confirmation,
            reason=reason
            if withheld_code is None
            else Reason(code=withheld_code, detail="the generated reply was withheld"),
            resolutionClaimKind=str(draft.claim["kind"]) if withheld_code is None else "none",
            grounding=draft.grounding,
        )
        self.store.save_turn(
            result,
            company_id=request.companyId,
            proposal=proposal,
            offers=[offer.model_dump() for offer in offers],
        )
        return result

    def _intent_summary(self, interpretation: Any) -> dict[str, Any]:
        return interpretation.summary()

    def _current_proposal(self, context: AuthorizedContext) -> dict[str, Any] | None:
        if context.proposal is not None:
            return dict(context.proposal)
        return self.store.latest_proposal(context.company_id, str(context.case["caseId"]))

    def _presented_offers(self, context: AuthorizedContext) -> list[Offer]:
        stored = self.store.presented_offers(context.company_id, str(context.case["caseId"]))
        offers: list[Offer] = []
        for entry in stored:
            try:
                offers.append(Offer.model_validate(entry))
            except ValidationError:  # a cached offer that no longer validates is simply dropped
                continue
        return offers

    @staticmethod
    def _offer_with_effects(offer: Offer, live: LiveBookingFacts) -> Offer:
        return offer.model_copy(update={"materialEffects": material_effects(offer, live)})

    @staticmethod
    def _booking_id(service_case: Mapping[str, Any]) -> str | None:
        details = (service_case.get("request") or {}).get("details") or {}
        booking_id = details.get("bookingId")
        return str(booking_id) if isinstance(booking_id, str) and booking_id else None

    @staticmethod
    def _handled_references(
        actor: Mapping[str, Any],
        service_case: Mapping[str, Any],
        proposal: Mapping[str, Any] | None,
        operations: list[dict[str, Any]] | tuple[Mapping[str, Any], ...],
        live: LiveBookingFacts | None,
    ) -> frozenset[str]:
        """The references this turn may legitimately mention, and no others."""
        handled: set[str] = {
            str(actor.get("actorId")),
            str(service_case.get("caseId")),
            str(service_case.get("companyId")),
        }
        for grant in actor.get("authorities", []):
            handled.add(str(grant.get("resourceId")))
        for participant in service_case.get("participants", []):
            if participant.get("actorId"):
                handled.add(str(participant["actorId"]))
            address = (participant.get("channelAddress") or {}).get("address")
            if address:
                handled.add(str(address))
        details = (service_case.get("request") or {}).get("details") or {}
        if details.get("bookingId"):
            handled.add(str(details["bookingId"]))
        if proposal is not None and proposal.get("proposalId"):
            handled.add(str(proposal["proposalId"]))
        verification = service_case.get("verification") or {}
        if verification.get("verificationId"):
            handled.add(str(verification["verificationId"]))
        for operation in operations:
            if operation.get("operationId"):
                handled.add(str(operation["operationId"]))
            if operation.get("externalReference"):
                handled.add(str(operation["externalReference"]))
        if live is not None:
            if live.booking.reference:
                handled.add(live.booking.reference)
            handled.add(live.booking.bookingId)
        return frozenset(handled)
