"""Typed intent for the concierge conversation.

The model provider returns an `Interpretation`; the service decides what may be done with
it. Keeping the interpretation typed is what stops a model from smuggling an action
through free text: routing reads `intent`, `affirmation`, `declined` and `slot_hint`, and
anything it does not recognise becomes `UNSUPPORTED`.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum

WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
MONTHS = (
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
)

ORDINALS = {"first": 1, "second": 2, "third": 3, "fourth": 4, "1st": 1, "2nd": 2, "3rd": 3, "4th": 4}
NUMBER_WORDS = {
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
}


class Intent(str, Enum):
    UPDATE_BOOKING = "update_booking"
    BOOKING_STATUS = "booking_status"
    REQUEST_HANDOFF = "request_handoff"
    UNSUPPORTED = "unsupported"


@dataclass(frozen=True)
class SlotHint:
    """What the customer asked for, in the terms the backend quotes slots in."""

    weekday: str | None = None
    date: str | None = None
    time: str | None = None
    ordinal: int | None = None
    raw: str | None = None

    def describe(self) -> str:
        parts: list[str] = []
        if self.weekday:
            parts.append(self.weekday.capitalize())
        if self.date:
            parts.append(self.date)
        if self.time:
            parts.append(f"at {self.time}")
        if self.ordinal and not (self.weekday or self.date or self.time):
            parts.append(f"option {self.ordinal}")
        return " ".join(parts) or "no usable slot"


@dataclass(frozen=True)
class Interpretation:
    intent: Intent
    affirmation: bool = False
    declined: bool = False
    slot_hint: SlotHint | None = None
    references: tuple[str, ...] = ()
    note: str | None = None
    extra: dict[str, str] = field(default_factory=dict)

    def summary(self) -> dict[str, object]:
        return {
            "kind": self.intent.value,
            "affirmation": self.affirmation,
            "declined": self.declined,
            "slotHint": (
                {
                    "weekday": self.slot_hint.weekday,
                    "date": self.slot_hint.date,
                    "time": self.slot_hint.time,
                    "ordinal": self.slot_hint.ordinal,
                    "raw": self.slot_hint.raw,
                }
                if self.slot_hint
                else None
            ),
            "references": list(self.references),
            "note": self.note,
        }


def normalize_time(hour: int, minute: int, meridiem: str | None) -> str | None:
    """Normalise a spoken time to the `HH:MM` the backend quotes."""
    if minute not in range(60):
        return None
    if meridiem:
        lowered = meridiem.lower()
        if not 1 <= hour <= 12:
            return None
        if lowered == "am":
            hour = 0 if hour == 12 else hour
        else:
            hour = 12 if hour == 12 else hour + 12
    if not 0 <= hour <= 23:
        return None
    return f"{hour:02d}:{minute:02d}"
