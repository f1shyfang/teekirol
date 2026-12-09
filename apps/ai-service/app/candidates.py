"""Screening for text the model generated.

The model is a candidate source, not an authority. Everything it produces is checked here
before this service stores it in its turn cache or returns it to the composition root:

- full payment card numbers and labelled secrets refuse the candidate outright, because a
  substitution cannot make them safe to publish;
- recognizable email addresses, phone numbers and labelled postal addresses are masked with
  the same fixed placeholders the platform guard uses;
- a candidate that would consist only of placeholders is refused, since there is nothing left
  to say.

This is a bounded, local, deterministic screen written against the standard library so it runs
with no model, no network and no dependency on the guard package. It is deliberately narrower
than the platform detector release in `@teekirol/guardrails`: a generated reply is still gated
again at publication by the owning adapter, and this screen exists so that unsafe model text is
never cached or returned in the first place. Names and unlabelled postal addresses have no
reliable general detector at this layer and are not guessed at; structured name fields are
omitted by the composition root before they reach this process.

Nothing here records the matched value: a refusal carries a bounded code, and a redaction
carries the placeholder text only.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .boundary import MAX_BODY_CODE_UNITS, is_well_formed, utf16_length

PLACEHOLDER_EMAIL = "[email]"
PLACEHOLDER_PHONE = "[phone]"
PLACEHOLDER_POSTAL = "[postal_address]"

_EMAIL = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
# A phone number is not a date, a time or a price: it needs at least eight digits and either an
# international prefix or a grouped separator, which none of those have.
_PHONE = re.compile(r"(?<![\w.])(?:\+\d[\d ()\-.]{6,}\d|\(?\d{2,4}\)?[ ][\d ][\d ()\-.]{4,}\d)(?![\w.])")
_POSTAL = re.compile(
    r"\b\d{1,6}\s+[A-Z][A-Za-z]{1,20}\s+"
    r"(?:Street|St|Road|Rd|Avenue|Ave|Drive|Dr|Lane|Ln|Court|Ct|Place|Pl|Way|Parade|Pde"
    r"|Crescent|Cres|Terrace|Tce|Highway|Hwy)\b"
)
_CARD_LIKE = re.compile(r"(?<!\d)(?:\d[ \-]?){12,18}\d(?!\d)")
_SECRET = re.compile(
    r"(?i)\b(?:pin|password|passcode|otp|one[\s\-]?time\s+code|verification\s+code|security\s+code)\b"
    r"\s*(?:is|was|:|=)?\s*[A-Za-z0-9]{3,10}\b"
)


@dataclass(frozen=True)
class CandidateVerdict:
    """The outcome for one generated candidate."""

    ok: bool
    text: str
    redacted: bool
    code: str | None = None


def _luhn(digits: str) -> bool:
    total = 0
    for index, character in enumerate(reversed(digits)):
        value = int(character)
        if index % 2 == 1:
            value *= 2
            if value > 9:
                value -= 9
        total += value
    return total % 10 == 0


def _card_spans(text: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    for match in _CARD_LIKE.finditer(text):
        digits = re.sub(r"\D", "", match.group(0))
        if 13 <= len(digits) <= 19 and _luhn(digits):
            spans.append((match.start(), match.end()))
    return spans


def _phone_spans(text: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    for match in _PHONE.finditer(text):
        candidate = match.group(0).strip()
        digits = re.sub(r"\D", "", candidate)
        if not 8 <= len(digits) <= 15:
            continue
        spans.append((match.start(), match.end()))
    return spans


def _sub_spans(text: str, spans: list[tuple[int, int]], placeholder: str) -> str:
    if not spans:
        return text
    pieces: list[str] = []
    cursor = 0
    for start, end in sorted(spans):
        if start < cursor:
            continue
        pieces.append(text[cursor:start])
        pieces.append(placeholder)
        cursor = end
    pieces.append(text[cursor:])
    return "".join(pieces)


def _only_placeholders(text: str) -> bool:
    remainder = text
    for placeholder in (PLACEHOLDER_EMAIL, PLACEHOLDER_PHONE, PLACEHOLDER_POSTAL, "[redacted]"):
        remainder = remainder.replace(placeholder, " ")
    return remainder.strip(" \t\r\n.,;:!?()[]{}-'\u2013\u2014\"") == ""


def screen_candidate(text: str) -> CandidateVerdict:
    """Check one candidate before it is cached or returned."""
    if not isinstance(text, str) or not text.strip():
        return CandidateVerdict(ok=False, text="", redacted=False, code="empty_text")
    if not is_well_formed(text):
        return CandidateVerdict(ok=False, text="", redacted=False, code="malformed_unicode")
    if utf16_length(text) > MAX_BODY_CODE_UNITS:
        return CandidateVerdict(ok=False, text="", redacted=False, code="body_too_large")

    # A blocking class refuses the whole candidate: no substitution makes a card number or a
    # live secret safe to publish, and masking would imply the rest is trustworthy.
    if _card_spans(text):
        return CandidateVerdict(ok=False, text="", redacted=False, code="payment_credential")
    if _SECRET.search(text):
        return CandidateVerdict(ok=False, text="", redacted=False, code="verification_secret")

    masked = _EMAIL.sub(PLACEHOLDER_EMAIL, text)
    masked = _POSTAL.sub(PLACEHOLDER_POSTAL, masked)
    masked = _sub_spans(masked, _phone_spans(masked), PLACEHOLDER_PHONE)
    redacted = masked
    # This holds whether the placeholders came from masking or were generated directly: a
    # reply that says only "[email]" carries nothing a customer can act on.
    if _only_placeholders(redacted):
        return CandidateVerdict(ok=False, text="", redacted=False, code="content_only_placeholders")
    return CandidateVerdict(ok=True, text=redacted, redacted=redacted != text)


__all__ = [
    "CandidateVerdict",
    "PLACEHOLDER_EMAIL",
    "PLACEHOLDER_PHONE",
    "PLACEHOLDER_POSTAL",
    "screen_candidate",
]
