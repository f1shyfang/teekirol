"""One held turn's draft: a closed view in, one typed outcome out.

A held turn is the admitted inbound of a completed verification. The orchestrator owes it one
final reply, and the model that drafts it is the deterministic provider this service already
ships: `InterpretationRequest` in, `Interpretation` out, and `ReplyRequest` phrased by `compose`.
Nothing else in this module decides anything.

Two rules make it safe to read a held view here:

- **the view is all it gets.** No actor, case, proposal, operation, handoff, provider fact, proof,
  grant or credential is accepted, so a draft cannot cite one. Every fixed sentence below is
  about what this channel cannot do; none of them asserts that a booking changed, that a lookup
  returned a record or that a person took the conversation over;
- **no booking facts exist here.** A live booking lookup for these cases is not established, so
  this handler never invents one: a request it cannot serve from the view is answered with a
  fixed, claim-free sentence, and a view that carries nothing to answer is answered with a
  clarification rather than a guess.

A request for a person is reported as the discrete `request_handoff` outcome. It is not a
transfer: the atomic handoff authority and its writes belong to the orchestrator, and this
service publishes nothing on its own.
"""

from __future__ import annotations

from .intent import Intent
from .models import HeldReplyRequest, HeldReplyResult
from .provider import InterpretationRequest, ModelProvider, ReplyRequest

# The customer asked for a person. Nothing has been transferred, and the sentence says so: this
# service cannot move a conversation to anyone, so it must not read as though it did.
HANDOFF_TEXT = "I can't transfer this conversation to a person, and nothing has been transferred."

# The customer asked for a booking change. This channel may not write to the booking system, so the
# change is declined in the open: no proposal, no confirmation and no claim that one was recorded.
DECLINE_TEXT = "I can't change a booking from this conversation, and nothing has been changed."

# The customer asked about a booking. Without a live lookup this service holds no booking fact, so
# it says what it cannot do instead of describing a record it never read.
LOOKUP_TEXT = (
    "I can't look up booking details from this conversation, so I can't confirm a time or date. "
    "Nothing has been changed."
)

# The view carries the request the customer already made, so the reply can acknowledge it without
# inventing anything beyond what the transcript holds.
REPLY_TEXT = (
    "I have your request here, and nothing has been changed. This conversation can only reply "
    "with what it already holds."
)

# The view carries no usable request to answer: ask for one rather than answer something else.
CLARIFY_TEXT = "I don't have enough detail here to answer that. Could you say a little more about what you need?"


def draft(request: HeldReplyRequest, provider: ModelProvider) -> HeldReplyResult:
    """Draft one held turn from its closed view, deterministically.

    The interpretation is typed, so routing reads `intent` alone: free text can select one of the
    outcomes below and can never name a claim, a proposal or an operation of its own.
    """
    interpretation = provider.interpret(
        InterpretationRequest(
            text=request.text,
            channel=request.channel,
            requested_at=request.requestedAt,
        )
    )
    kind, answer = _outcome(interpretation.intent, has_request=request.requestSummary is not None)
    # The reply is phrased through the provider's own `compose` boundary, exactly as every other
    # customer reply in this service is, with the fixed sentence as the only fact it may cite.
    text = provider.compose(
        ReplyRequest(
            kind="answer",
            facts={"answerText": answer},
            fallback_text=answer,
            channel=request.channel,
        )
    )
    return HeldReplyResult(kind=kind, text=text)


def _outcome(intent: Intent, *, has_request: bool) -> tuple[str, str]:
    """The one typed outcome for an interpreted intent, and the sentence that carries it."""
    if intent == Intent.REQUEST_HANDOFF:
        return "request_handoff", HANDOFF_TEXT
    if intent == Intent.UPDATE_BOOKING:
        # This includes a bare "yes": with no proposal in the view there is nothing to confirm, and
        # a booking change is declined in this channel either way.
        return "declined_change", DECLINE_TEXT
    if intent == Intent.BOOKING_STATUS:
        return "reply", LOOKUP_TEXT
    if has_request:
        return "reply", REPLY_TEXT
    return "clarification", CLARIFY_TEXT


__all__ = [
    "CLARIFY_TEXT",
    "DECLINE_TEXT",
    "HANDOFF_TEXT",
    "LOOKUP_TEXT",
    "REPLY_TEXT",
    "draft",
]
