"""Teekirol Conversations Python SDK preview.

The public surface of this distribution is the entered async client, the frozen
wire records and the typed failures below. ``__version__`` stays a conventional
module attribute for distribution metadata checks and is deliberately not part of
``__all__``, which lists only the client, the records and the errors.

The packaged authoritative OpenAPI artifact is read through the private
``teekirol_conversations._contract`` helper; it is not part of this surface.
"""

from teekirol_conversations.client import ConversationsClient
from teekirol_conversations.errors import (
    ClientErrorCode,
    ConversationsAbortError,
    ConversationsError,
    ConversationsErrorCode,
    ConversationsInputError,
    ConversationsNetworkError,
    ConversationsResponseError,
    WireErrorCode,
)
from teekirol_conversations.models import (
    Challenge,
    ConversationAccess,
    ConversationHandoff,
    ConversationMessage,
    ConversationOperationId,
    ConversationStart,
    ConversationState,
    HandoffResult,
    HandoffStatus,
    MessagePage,
    MessageReceipt,
    MessageRole,
    ReceiptStatus,
    VerificationOutcome,
    VerificationResult,
    VerificationState,
)

__all__ = [
    "Challenge",
    "ClientErrorCode",
    "ConversationAccess",
    "ConversationHandoff",
    "ConversationMessage",
    "ConversationOperationId",
    "ConversationStart",
    "ConversationState",
    "ConversationsAbortError",
    "ConversationsClient",
    "ConversationsError",
    "ConversationsErrorCode",
    "ConversationsInputError",
    "ConversationsNetworkError",
    "ConversationsResponseError",
    "HandoffResult",
    "HandoffStatus",
    "MessagePage",
    "MessageReceipt",
    "MessageRole",
    "ReceiptStatus",
    "VerificationOutcome",
    "VerificationResult",
    "VerificationState",
    "WireErrorCode",
]

__version__ = "0.1.0"
