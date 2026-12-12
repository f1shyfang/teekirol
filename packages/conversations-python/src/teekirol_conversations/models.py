"""Frozen public records for the Teekirol Conversations HTTP API, version 1.

Every record is a frozen, slotted dataclass with snake_case attributes. Sequences
are immutable tuples and every status or verdict attribute is a closed
``Literal`` union, so a caller can narrow results statically and cannot mutate a
returned record.

Identifiers supplied by the caller (conversation, start key, client message,
challenge and proof submission) are canonical lowercase UUIDv4 strings. Server
generated message and request identifiers are hyphenated UUIDs in either hex
case, with no version or variant constraint: the SDK keeps their exact
characters and never normalises them. Page message text is any string, including
the empty one. Timestamps are the exact UTC RFC 3339 strings the server sent,
with millisecond precision and a literal ``Z``.

Successful responses may gain optional fields in a compatible preview release.
The projections in :mod:`teekirol_conversations.validation` read only the
declared fields below and ignore additive ones, recursively.

Every record keeps its typed attributes, equality and hash identity, but the
default representation omits the two values the contract keeps out of object
representations: the transcript text of a message and a page's pagination
cursor. Both stay readable through their attributes; only formatting hides them.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, TypeAlias

#: Published ``operationId`` values, one per SDK entry point.
ConversationOperationId: TypeAlias = Literal[
    "startConversation",
    "sendMessage",
    "retryMessage",
    "getConversation",
    "listMessages",
    "submitVerification",
    "retryVerification",
    "requestHandoff",
]

#: Case attachment and read authorization reported for the caller.
ConversationAccess: TypeAlias = Literal["empty", "locked", "verified"]

#: Committed verification state for the caller's own conversation.
VerificationState: TypeAlias = Literal[
    "none",
    "issuing",
    "answerable",
    "checking",
    "verified",
    "locked",
    "expired",
    "unavailable",
]

#: Durable message direction and trusted sender provenance.
MessageRole: TypeAlias = Literal["customer", "assistant", "adviser"]

#: Public proof verdict.
VerificationOutcome: TypeAlias = Literal["verified", "mismatched", "locked", "expired"]

#: Public adviser request status.
HandoffStatus: TypeAlias = Literal[
    "requested", "accepted", "in_progress", "completed", "cancelled"
]

#: Receipt status; a receipt acknowledges durable admission only.
ReceiptStatus: TypeAlias = Literal["accepted"]


@dataclass(frozen=True, slots=True)
class ConversationStart:
    """201 body of ``startConversation``.

    Repeating the identical scoped start key returns exactly these values.
    """

    conversation_id: str
    created_at: str


@dataclass(frozen=True, slots=True)
class MessageReceipt:
    """202 body of ``sendMessage`` and ``retryMessage``.

    It acknowledges durable, recoverable intake only. ``accepted_at`` is the
    first durable admission instant and is preserved across retries.
    """

    conversation_id: str
    client_message_id: str
    message_id: str
    accepted_at: str
    status: ReceiptStatus


@dataclass(frozen=True, slots=True)
class Challenge:
    """The caller's own applicable public challenge while it is answerable."""

    challenge_id: str
    expires_at: str


@dataclass(frozen=True, slots=True)
class ConversationHandoff:
    """The active adviser request row for this conversation."""

    status: HandoffStatus


@dataclass(frozen=True, slots=True)
class ConversationState:
    """200 body of ``getConversation``.

    Nullable fields arrive explicitly as ``None`` rather than omitted, and the
    projection requires each of them to be present.
    """

    conversation_id: str
    created_at: str
    access: ConversationAccess
    verification_state: VerificationState
    challenge: Challenge | None
    retry_submission_id: str | None
    handoff: ConversationHandoff | None


@dataclass(frozen=True, slots=True)
class ConversationMessage:
    """One currently authorized message row of a ``listMessages`` page.

    ``text`` stays available as an attribute but is excluded from the default
    representation, because transcript text never belongs in a formatted object.
    """

    message_id: str
    role: MessageRole
    created_at: str
    text: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class MessagePage:
    """200 body of ``listMessages``.

    ``next_cursor`` is the server's opaque nonempty Unicode scalar string, or
    ``None`` on the last page. The SDK never inspects, trims, decodes, lengthens
    or invents one, and the default representation omits it.
    """

    messages: tuple[ConversationMessage, ...]
    next_cursor: str | None = field(repr=False)


@dataclass(frozen=True, slots=True)
class VerificationResult:
    """200 body of ``submitVerification`` and ``retryVerification``."""

    outcome: VerificationOutcome


@dataclass(frozen=True, slots=True)
class HandoffResult:
    """200 body of ``requestHandoff``."""

    status: HandoffStatus
