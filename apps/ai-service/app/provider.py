"""The model-provider boundary.

The service asks a provider for two things and trusts it for neither:

- `interpret`: turn the customer's words into a typed `Interpretation`;
- `compose`: phrase a customer reply from facts the service already verified.

Everything a reply asserts comes from a verified read or execution result, and
`app/replies.py` rejects a composed draft that cites a reference the service does not
hold. The only provider shipped here is deterministic and local, so the service runs with
no credentials and no network. A hosted model is added by implementing `ModelProvider`
and registering it in `PROVIDERS`; nothing else in the service changes.

No provider is allowed to execute a write. Writes stay behind execution (assignment E).
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

from .intent import (
    MONTHS,
    NUMBER_WORDS,
    ORDINALS,
    WEEKDAYS,
    Intent,
    Interpretation,
    SlotHint,
    normalize_time,
)

UUID_PATTERN = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")
REFERENCE_PATTERN = re.compile(r"\b[A-Z]{2,4}-\d{3,8}\b")
PHONE_PATTERN = re.compile(r"(?<![\w.])\+?\d{9,15}\b")
EMAIL_PATTERN = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]{2,}\b")

AFFIRMATIONS = (
    "yes",
    "yeah",
    "yep",
    "yup",
    "sure",
    "ok",
    "okay",
    "confirm",
    "confirmed",
    "correct",
    "absolutely",
    "definitely",
    "please do",
    "go ahead",
    "do it",
    "that's fine",
    "that is fine",
    "that works",
    "sounds good",
    "perfect",
    "fine",
)
CONFIRMATION_ACTIONS = (
    "confirm",
    "confirm it",
    "confirm it again",
    "confirm the change",
    "confirm this change",
    "confirm the booking change",
    "do it",
    "go ahead",
    "go ahead with the change",
    "make the change",
    "please do",
    "proceed",
)
AFFIRMATION_PATTERN = re.compile(
    r"(?:(?:" + "|".join(AFFIRMATIONS) + r")(?:,? (?:please|thanks|thank you))?"
    r"|(?:(?:" + "|".join(AFFIRMATIONS) + r"),? )?(?:please )?(?:"
    + "|".join(CONFIRMATION_ACTIONS) + r")(?:,? please)?"
    r"|i confirm(?: it| (?:the|this) (?:booking )?change)?)[.!]?"
)
DECLINE_PATTERN = re.compile(
    r"(?:no(?:pe)?|actually,? no)(?:, [^?？]+|,? (?:thanks|thank you))?[.!]?"
    r"|(?:no,? )?(?:please )?(?:cancel (?:it|that|(?:the|this) (?:booking )?change)|never mind|stop|wait|not yet)[.!]?"
    r"|(?:no,? )?(?:please )?(?:don't|do not) (?:confirm|change|move|reschedule|book|go ahead)\b[^?？]*"
    r"|(?:no,? )?i (?:don't|do not) (?:want|confirm|accept|approve|agree to)\b[^?？]*"
)

HANDOFF_WORDS = ("human", "operator", "manager", "real person", "speak to someone", "talk to someone", "transfer me")
MOVE_WORDS = (
    "move",
    "change",
    "reschedule",
    "shift",
    "push",
    "swap",
    "bring forward",
    "later",
    "earlier",
    "another time",
    "another day",
    "different time",
    "different day",
)
STATUS_WORDS = (
    "when is my booking",
    "what time",
    "what date",
    "what day",
    "booking details",
    "check my booking",
    "my booking is",
    "remind me",
    "do i have a booking",
    "confirm my booking",
    "where is my booking",
)

TIME_PATTERNS = (
    re.compile(r"\b(\d{1,2}):(\d{2})\s*(am|pm)?\b"),
    re.compile(r"\b(\d{1,2})\s*(am|pm)\b"),
    re.compile(r"\b(\d{1,2})\s*o'?clock\b"),
    re.compile(r"\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*o'?clock\b"),
)
ISO_DATE_PATTERN = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
DAY_MONTH_PATTERN = re.compile(
    r"\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(" + "|".join(MONTHS) + r")\b", re.IGNORECASE
)
MONTH_DAY_PATTERN = re.compile(
    r"\b(" + "|".join(MONTHS) + r")\s+(\d{1,2})(?:st|nd|rd|th)?\b", re.IGNORECASE
)
WEEKDAY_PATTERN = re.compile(
    r"\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|weds|wed|thurs|thur|thu|fri|satur|sat|sun)\b",
    re.IGNORECASE,
)
ORDINAL_PATTERN = re.compile(r"\b(first|second|third|fourth|1st|2nd|3rd|4th)\b", re.IGNORECASE)

_SLOT_DATE = "|".join(pattern.pattern for pattern in (ISO_DATE_PATTERN, DAY_MONTH_PATTERN, MONTH_DAY_PATTERN))
_SLOT_TIME = "|".join(pattern.pattern for pattern in TIME_PATTERNS)
AFFIRMATION_WITH_SLOT_PATTERN = re.compile(
    rf"(?P<assent>.+?),? (?:for |on |to )?(?P<slot>"
    rf"{WEEKDAY_PATTERN.pattern}(?: (?:{_SLOT_DATE}))?(?: (?:at )?(?:{_SLOT_TIME}))?"
    rf"|(?:{_SLOT_DATE})(?: (?:at )?(?:{_SLOT_TIME}))?"
    rf"|(?:at )?(?:{_SLOT_TIME})|(?:the )?{ORDINAL_PATTERN.pattern}(?: option)?)[.!]?"
)

WEEKDAY_ALIASES = {
    "monday": "monday",
    "mon": "monday",
    "tuesday": "tuesday",
    "tues": "tuesday",
    "tue": "tuesday",
    "wednesday": "wednesday",
    "weds": "wednesday",
    "wed": "wednesday",
    "thursday": "thursday",
    "thurs": "thursday",
    "thur": "thursday",
    "thu": "thursday",
    "friday": "friday",
    "fri": "friday",
    "saturday": "saturday",
    "satur": "saturday",
    "sat": "saturday",
    "sunday": "sunday",
    "sun": "sunday",
}


class ProviderUnavailable(RuntimeError):
    """The requested provider is not registered in this build."""


@dataclass(frozen=True)
class InterpretationRequest:
    text: str
    channel: str
    requested_at: str
    offered_slots: tuple[Mapping[str, Any], ...] = ()
    availability: tuple[Mapping[str, Any], ...] = ()
    known_references: tuple[str, ...] = ()


@dataclass(frozen=True)
class ReplyRequest:
    """A reply to phrase, with the facts it may mention and a grounded fallback."""

    kind: str
    facts: Mapping[str, Any]
    fallback_text: str
    channel: str
    required_references: tuple[str, ...] = ()
    allowed_references: tuple[str, ...] = field(default_factory=tuple)


class ModelProvider(Protocol):
    name: str

    def interpret(self, request: InterpretationRequest) -> Interpretation: ...

    def compose(self, request: ReplyRequest) -> str: ...


class DeterministicIntentProvider:
    """A local provider with no credentials: rules in, typed intent and wording out.

    It exists so the booking slice runs end to end offline and so tests can replay a
    conversation exactly. It deliberately does not decide anything: `interpret` reports
    what the customer said, `compose` phrases facts it is given.
    """

    name = "deterministic"

    # -- interpretation ----------------------------------------------------

    def interpret(self, request: InterpretationRequest) -> Interpretation:
        text = request.text.strip()
        lowered = " ".join(text.lower().replace("’", "'").split())
        references = _extract_references(text)
        declined = _is_declined(lowered)
        slot_hint = _extract_slot_hint(text, lowered)
        affirmation = not declined and _is_affirmation(lowered, slot_hint)

        if any(word in lowered for word in HANDOFF_WORDS):
            return Interpretation(
                intent=Intent.REQUEST_HANDOFF,
                affirmation=affirmation,
                declined=declined,
                slot_hint=slot_hint,
                references=references,
                note="customer asked for a person",
            )
        if any(word in lowered for word in MOVE_WORDS):
            return Interpretation(
                intent=Intent.UPDATE_BOOKING,
                affirmation=affirmation,
                declined=declined,
                slot_hint=slot_hint,
                references=references,
            )
        if any(word in lowered for word in STATUS_WORDS):
            return Interpretation(
                intent=Intent.BOOKING_STATUS,
                affirmation=affirmation,
                declined=declined,
                slot_hint=slot_hint,
                references=references,
            )
        if affirmation or declined:
            # "yes" on its own only means something against a pending proposal; the
            # service decides whether one exists.
            return Interpretation(
                intent=Intent.UPDATE_BOOKING,
                affirmation=affirmation,
                declined=declined,
                slot_hint=slot_hint,
                references=references,
                note="bare reply to the pending proposal",
            )
        if slot_hint is not None:
            # A bare slot ("the 10 o'clock one") selects from the times already offered.
            return Interpretation(
                intent=Intent.UPDATE_BOOKING,
                references=references,
                slot_hint=slot_hint,
                note="slot selection",
            )
        return Interpretation(
            intent=Intent.UNSUPPORTED,
            references=references,
            slot_hint=slot_hint,
            note="no supported booking intent recognised",
        )

    # -- phrasing ----------------------------------------------------------

    def compose(self, request: ReplyRequest) -> str:
        facts = request.facts
        slot = str(facts.get("slotText", "the requested time"))
        fee = str(facts.get("feeText", ""))
        reference = str(facts.get("referenceText", ""))
        alternatives = [str(item) for item in facts.get("alternativeTexts", []) or []]
        currency_fee = f"{fee}." if fee else ""

        if request.kind == "confirmed":
            return f"Done — your booking now shows {slot}. The booking reference is {reference}."
        if request.kind == "pending":
            return f"I've sent the change to {slot} to the booking system and it has not confirmed it yet. I'll update you as soon as it does."
        if request.kind == "unknown_outcome":
            return f"I'm checking with the booking system whether the change to {slot} went through, and I will not send it twice."
        if request.kind == "rejected":
            return f"The booking system did not accept {slot}. Your booking has not changed."
        if request.kind == "options" and alternatives:
            listed = ", ".join(alternatives[:-1]) + f" or {alternatives[-1]}" if len(alternatives) > 1 else alternatives[0]
            lead = str(facts.get("leadIn", "")).strip()
            return f"{lead} I can offer {listed}. Which one works for you?".strip()
        if request.kind == "proposal":
            return f"I can move you to {slot}. {currency_fee} Say yes and I'll send it to the booking system.".strip()
        if request.kind == "changed_price":
            previous = facts.get("previousFeeText")
            movement = f" from {previous} to {fee}" if previous else f" to {fee}"
            return (
                f"The price for {slot} has changed{movement}. Your earlier confirmation no longer applies — "
                "say yes and I'll go ahead at the new price."
            )
        if request.kind == "answer":
            return str(facts.get("answerText", request.fallback_text))
        return request.fallback_text


def _extract_references(text: str) -> tuple[str, ...]:
    found: list[str] = []
    for pattern in (UUID_PATTERN, REFERENCE_PATTERN, PHONE_PATTERN, EMAIL_PATTERN):
        found.extend(match.group(0) for match in pattern.finditer(text))
    seen: dict[str, None] = {}
    for value in found:
        seen.setdefault(value, None)
    return tuple(seen)


def _is_declined(lowered: str) -> bool:
    return DECLINE_PATTERN.fullmatch(lowered) is not None


def _is_affirmation(lowered: str, slot_hint: SlotHint | None) -> bool:
    # Require a whole reply that grants consent. Approval words can also occur in
    # questions, acknowledgments with reservations, and requests to decide later.
    if AFFIRMATION_PATTERN.fullmatch(lowered) is not None:
        return True
    named_slot = AFFIRMATION_WITH_SLOT_PATTERN.fullmatch(lowered)
    if named_slot is None or slot_hint is None or AFFIRMATION_PATTERN.fullmatch(named_slot["assent"]) is None:
        return False
    # A malformed time must not fall back to confirming the only slot on that day.
    return slot_hint.time is not None or not any(pattern.search(named_slot["slot"]) for pattern in TIME_PATTERNS)


def _extract_slot_hint(text: str, lowered: str) -> SlotHint | None:
    date: str | None = None
    weekday: str | None = None
    time_value: str | None = None
    ordinal: int | None = None
    raw_parts: list[str] = []

    iso_match = ISO_DATE_PATTERN.search(text)
    day_month = DAY_MONTH_PATTERN.search(text)
    month_day = MONTH_DAY_PATTERN.search(text)
    if iso_match:
        date = iso_match.group(1)
        raw_parts.append(iso_match.group(0))
    elif day_month:
        month = MONTHS.index(day_month.group(2).lower()) + 1
        date = f"{month:02d}-{int(day_month.group(1)):02d}"
        raw_parts.append(day_month.group(0))
    elif month_day:
        month = MONTHS.index(month_day.group(1).lower()) + 1
        date = f"{month:02d}-{int(month_day.group(2)):02d}"
        raw_parts.append(month_day.group(0))

    weekday_match = WEEKDAY_PATTERN.search(lowered)
    if weekday_match:
        weekday = WEEKDAY_ALIASES.get(weekday_match.group(1).lower())
        if weekday in WEEKDAYS:
            raw_parts.append(weekday_match.group(0))
        else:
            weekday = None

    for index, pattern in enumerate(TIME_PATTERNS):
        match = pattern.search(text)
        if not match:
            continue
        if index == 0:
            time_value = normalize_time(int(match.group(1)), int(match.group(2)), match.group(3))
        elif index == 1:
            time_value = normalize_time(int(match.group(1)), 0, match.group(2))
        elif index == 2:
            time_value = normalize_time(int(match.group(1)), 0, None)
        else:
            time_value = normalize_time(NUMBER_WORDS[match.group(1).lower()], 0, None)
        if time_value:
            raw_parts.append(match.group(0))
            break

    ordinal_match = ORDINAL_PATTERN.search(lowered)
    if ordinal_match:
        ordinal = ORDINALS.get(ordinal_match.group(1).lower())
        raw_parts.append(ordinal_match.group(0))

    if not any((date, weekday, time_value, ordinal)):
        return None
    return SlotHint(
        weekday=weekday, date=date, time=time_value, ordinal=ordinal, raw=" ".join(raw_parts) or None
    )


PROVIDERS: dict[str, type[ModelProvider]] = {"deterministic": DeterministicIntentProvider}


def resolve_provider(name: str | None) -> ModelProvider:
    key = (name or "deterministic").strip().lower()
    factory = PROVIDERS.get(key)
    if factory is None:
        raise ProviderUnavailable(
            f"provider {name!r} is not registered; available providers: {', '.join(sorted(PROVIDERS))}"
        )
    return factory()
