"""Request and result envelopes for the concierge conversation service.

Only the envelope is defined here. Every document that crosses the service boundary -
actor, case, verification, proposal, confirmation, operation, connector response and the
outbound message - is carried as a mapping and validated against the shared schemas in
`packages/shared-types/schemas/v1`, so the wire contract has exactly one definition.

The live booking facts are the one shape the service owns: it is the projection of a
scoped booking read that the orchestrator (J) or the fake connector supplies. Every
figure the concierge offers comes from these facts, never from the model.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

CONTRACT_VERSION = "1.0"
CHANNELS = ("web_chat", "email", "voice", "sms", "whatsapp")
Channel = Literal["web_chat", "email", "voice", "sms", "whatsapp"]

TurnKind = Literal[
    "clarification",
    "options",
    "proposal",
    "confirmation_ready",
    "reply",
    "handoff",
    "unsupported",
    "blocked",
]

CLAIM_KINDS = ("none", "answer_from_record", "action_confirmed", "pending_update", "next_step")


class Envelope(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Money(Envelope):
    amountMinor: int = Field(ge=0)
    currency: str = Field(pattern=r"^[A-Z]{3}$")

    def format(self) -> str:
        return f"{self.currency} {self.amountMinor // 100}.{self.amountMinor % 100:02d}"


class Slot(Envelope):
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    startTime: str = Field(pattern=r"^\d{2}:\d{2}$")


class ChannelAddress(Envelope):
    channel: Channel
    address: str = Field(min_length=3, max_length=320)


class BookingRecord(Envelope):
    bookingId: str
    serviceId: str
    serviceName: str = Field(min_length=1, max_length=200)
    currentSlot: Slot
    reference: str | None = Field(default=None, max_length=200)


class Availability(Envelope):
    """One slot the backend quoted, with the current price of changing to it."""

    slot: Slot
    feeMinor: int = Field(ge=0)
    priceDifferenceMinor: int = Field(default=0, ge=0)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    available: bool = True
    availabilityId: str | None = Field(default=None, max_length=200)


class LiveBookingFacts(Envelope):
    """A scoped read of the booking under discussion, taken at `readAt`."""

    readAt: str
    sourceRecord: str = Field(min_length=1, max_length=200)
    booking: BookingRecord
    availability: list[Availability] = Field(default_factory=list, max_length=50)
    policyVersion: str | None = Field(default=None, pattern=r"^[0-9]+\.[0-9]+\.[0-9]+$")


class ProviderSelection(Envelope):
    """The model provider to use for this turn. Only local providers exist today."""

    name: str = "deterministic"


class TurnRequest(Envelope):
    contractVersion: str = CONTRACT_VERSION
    companyId: str
    caseId: str
    messageId: str
    channel: Channel
    sender: ChannelAddress
    text: str = Field(min_length=1, max_length=8000)
    contentType: Literal["text", "audio_transcript", "attachment", "system"] = "text"
    requestedAt: str
    actor: dict[str, Any]
    case: dict[str, Any]
    verification: dict[str, Any] | None = None
    proposal: dict[str, Any] | None = None
    operations: list[dict[str, Any]] = Field(default_factory=list, max_length=20)
    handoff: dict[str, Any] | None = None
    live: LiveBookingFacts | None = None
    provider: ProviderSelection | None = None


class SlotHint(Envelope):
    weekday: str | None = None
    date: str | None = None
    time: str | None = None
    ordinal: int | None = None
    raw: str | None = None


class IntentSummary(Envelope):
    kind: Literal[
        "update_booking",
        "booking_status",
        "request_handoff",
        "unsupported",
        "not_interpreted",
    ]
    affirmation: bool = False
    declined: bool = False
    slotHint: SlotHint | None = None
    references: list[str] = Field(default_factory=list)
    note: str | None = None


class Reason(Envelope):
    code: str
    detail: str


class Offer(Envelope):
    offerId: str
    slot: Slot
    fee: Money
    priceDifference: Money
    totalDelta: Money
    materialEffects: list[str] = Field(min_length=1, max_length=10)
    availabilityId: str | None = None


class Grounding(Envelope):
    provider: str
    providerDraftUsed: bool = False
    rejectedDrafts: list[str] = Field(default_factory=list)


class TurnResult(Envelope):
    contractVersion: str = CONTRACT_VERSION
    turnId: str
    caseId: str
    kind: TurnKind
    evaluatedAt: str
    intent: IntentSummary
    customerMessage: dict[str, Any] | None = None
    offers: list[Offer] = Field(default_factory=list)
    proposal: dict[str, Any] | None = None
    confirmation: dict[str, Any] | None = None
    reason: Reason | None = None
    resolutionClaimKind: str = "none"
    grounding: Grounding


class HeldReplyRequest(Envelope):
    """The closed view one held turn is drafted from.

    Every field is projected by the caller from rows it has already proved under the active
    revision: the channel, the fact identities of the turn, the admitted text of the held message
    and the case's own public request summary as its separate review kept it. There is no place
    here for a raw case, a sender, a proposal, an operation, a handoff, a provider fact, a proof,
    a grant or a credential, so a caller cannot widen what the model may see by adding one.
    `requestSummary` is required and explicitly null when the case carries none or its review
    withheld it: an absent optional field is not defaulted here.
    """

    contractVersion: str = CONTRACT_VERSION
    companyId: str
    channel: Literal["web_chat"]
    caseId: str
    conversationId: str
    messageId: str
    requestedAt: str
    text: str = Field(min_length=1, max_length=8000)
    requestSummary: str | None


class HeldReplyResult(Envelope):
    """One bounded draft.

    `kind` is a closed set that names no claim, proposal, confirmation or operation: a `reply`
    answers the request, a `clarification` asks for what the view does not carry,
    `declined_change` refuses a booking change in this channel and offers an adviser,
    `booking_status` says the customer asked about the appointment the case was proved on, and
    `request_handoff` records that the customer asked for a person. None of them asserts that
    anything was changed or transferred.

    `booking_status` is a kind, never a disclosure: `text` is a bounded, claim-free placeholder
    that describes no date, time, zone or record, because no booking fact is read here. The
    orchestrator renders the sentence a customer reads about an appointment from its own
    deterministic facts copy, so this field is refused rather than published for this kind.
    """

    contractVersion: str = CONTRACT_VERSION
    kind: Literal["reply", "clarification", "declined_change", "booking_status", "request_handoff"]
    text: str = Field(min_length=1, max_length=500)


class ResultsSubmission(Envelope):
    """Verified backend facts the orchestrator reports back for a turn.

    Each entry is one of:

    - `{"kind": "operation", "operation": <operation document>}`
    - `{"kind": "connector_response", "response": <connector-response document>}`
    - `{"kind": "booking_read", "facts": <live booking facts>}`
    - `{"kind": "policy_decision", "decision": <policy-decision document>}`

    A result is evidence from a system of record. A model cannot submit one.
    """

    observedAt: str
    results: list[dict[str, Any]] = Field(min_length=1, max_length=20)
    channel: Channel | None = None
    sender: ChannelAddress | None = None
