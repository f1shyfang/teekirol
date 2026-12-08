"""Typed offers and fees.

Every number a customer sees comes from the live read: the fee, the price difference and
the slot itself. Nothing here invents a price or a time. When the read does not carry a
fee for a slot, the offer is still presented but it cannot become a proposal, because the
material effect would be unknown.
"""

from __future__ import annotations

import datetime
import uuid
from collections.abc import Iterable
from dataclasses import dataclass

from .intent import SlotHint
from .models import Availability, LiveBookingFacts, Money, Offer, Slot

OFFER_NAMESPACE = uuid.UUID("3d9f2a1e-6d4b-4f7a-9c2d-1b8e5a7c4f30")

WEEKDAY_NAMES = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
MONTH_NAMES = (
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
)


@dataclass(frozen=True)
class OfferMatch:
    matched: tuple[Offer, ...]
    available: tuple[Offer, ...]
    reason: str

    @property
    def ambiguous(self) -> bool:
        return len(self.matched) > 1


def slot_date(slot: Slot) -> datetime.date:
    return datetime.date.fromisoformat(slot.date)


def weekday_name(slot: Slot) -> str:
    return WEEKDAY_NAMES[slot_date(slot).weekday()]


def format_slot(slot: Slot) -> str:
    value = slot_date(slot)
    return f"{WEEKDAY_NAMES[value.weekday()]} {value.day} {MONTH_NAMES[value.month - 1]} at {slot.startTime}"


def format_money(money: Money) -> str:
    return money.format()


def offer_id(booking_id: str, slot: Slot, fee: Money) -> str:
    key = f"{booking_id}|{slot.date}|{slot.startTime}|{fee.amountMinor}|{fee.currency}"
    return str(uuid.uuid5(OFFER_NAMESPACE, key))


def material_effects_for(
    slot: Slot,
    fee: Money,
    price_difference: Money,
    facts: LiveBookingFacts | None,
) -> list[str]:
    """What the customer must be told before they confirm, in the fixture's words."""
    effects = [f"A change fee of {format_money(fee)} applies."]
    if price_difference.amountMinor:
        effects.append(f"The new time costs {format_money(price_difference)} more than your current booking.")
    if facts is not None:
        effects.append(f"The existing slot on {format_slot(facts.booking.currentSlot)} is released.")
    return effects[:10]


def material_effects(offer: Offer, facts: LiveBookingFacts | None) -> list[str]:
    return material_effects_for(offer.slot, offer.fee, offer.priceDifference, facts)


def offer_from_availability(
    booking_id: str, entry: Availability, facts: LiveBookingFacts | None = None
) -> Offer:
    fee = Money(amountMinor=entry.feeMinor, currency=entry.currency)
    difference = Money(amountMinor=entry.priceDifferenceMinor, currency=entry.currency)
    total = Money(amountMinor=entry.feeMinor + entry.priceDifferenceMinor, currency=entry.currency)
    return Offer(
        offerId=offer_id(booking_id, entry.slot, fee),
        slot=entry.slot,
        fee=fee,
        priceDifference=difference,
        totalDelta=total,
        materialEffects=material_effects_for(entry.slot, fee, difference, facts),
        availabilityId=entry.availabilityId,
    )


def offers_from_facts(facts: LiveBookingFacts) -> list[Offer]:
    return [
        offer_from_availability(facts.booking.bookingId, entry, facts)
        for entry in facts.availability
        if entry.available
    ]


def time_candidates(hint_time: str) -> set[str]:
    hour, _, minute = hint_time.partition(":")
    try:
        value = int(hour)
    except ValueError:
        return {hint_time}
    candidates = {f"{value:02d}:{minute or '00'}"}
    if value < 12:
        candidates.add(f"{value + 12:02d}:{minute or '00'}")
    elif value >= 13:
        candidates.add(f"{value - 12:02d}:{minute or '00'}")
    return candidates


def _matches_date(offer: Offer, hint: SlotHint) -> bool:
    if hint.date:
        if len(hint.date) == 10:
            return offer.slot.date == hint.date
        return offer.slot.date[5:] == hint.date
    if hint.weekday:
        return weekday_name(offer.slot).lower() == hint.weekday
    return True


def match_offers(offers: Iterable[Offer], hint: SlotHint | None) -> OfferMatch:
    available = tuple(offers)
    if not available:
        return OfferMatch(matched=(), available=(), reason="no_availability")
    if hint is None:
        return OfferMatch(matched=available, available=available, reason="no_slot_hint")

    candidates = [
        offer
        for offer in available
        if _matches_date(offer, hint)
        and (not hint.time or offer.slot.startTime in time_candidates(hint.time))
    ]
    if hint.ordinal and len(candidates) > 1:
        index = hint.ordinal - 1
        candidates = [candidates[index]] if 0 <= index < len(candidates) else candidates
    if not candidates:
        return OfferMatch(matched=(), available=available, reason="no_match")
    return OfferMatch(matched=tuple(candidates), available=available, reason="matched")
