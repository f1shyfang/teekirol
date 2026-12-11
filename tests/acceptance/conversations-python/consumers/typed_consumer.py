"""Strict external typing consumer for the installed Conversations Python SDK.

Run under ``mypy --strict`` from a directory outside the repository, against an
installed wheel and the hash-locked type-checking closure. It must type-check with
no error and no ignore comment: every public call below is awaited, every record
member is used at its declared type, the nullable members are narrowed explicitly,
the closed enums are matched exhaustively where a literal branch matters, and the
message page's ``tuple`` is read as an immutable sequence.
"""

from __future__ import annotations

import asyncio
from typing import Final

from teekirol_conversations import (
    Challenge,
    ConversationAccess,
    ConversationHandoff,
    ConversationMessage,
    ConversationsAbortError,
    ConversationsClient,
    ConversationsError,
    ConversationsInputError,
    ConversationsNetworkError,
    ConversationsResponseError,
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

BASE_URL: Final = "https://partner.example"
TOKEN: Final = (
    "tkc_3f9c1b62-7d84-4e51-9a0c-2b6f8e4d7a15."
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
)
SUBJECT: Final = "partner-alias_9f3c2a"
CONVERSATION_ID: Final = "0b7f4a1e-9d65-4c1b-8f2a-3e4d5c6b7a89"
CLIENT_MESSAGE_ID: Final = "5c8e2d40-1a3b-4f6c-9d7e-8b0a1c2d3e4f"
CHALLENGE_ID: Final = "1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b"
SUBMISSION_ID: Final = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d"
START_KEY: Final = "3c4d5e6f-7a8b-4c9d-9e0f-1a2b3c4d5e6f"

Refusal = tuple[str, int, str | None, int | None, bool]


def describe_outcome(outcome: VerificationOutcome) -> str:
    """Narrow the closed verification outcome enum."""
    if outcome == "verified":
        return "verified"
    if outcome in ("mismatched", "locked", "expired"):
        return outcome
    raise AssertionError(outcome)


def describe_handoff(status: HandoffStatus) -> str:
    """Narrow the closed adviser-request status enum."""
    if status in ("requested", "accepted", "in_progress"):
        return "open"
    return "closed"


def describe_access(access: ConversationAccess) -> str:
    """Narrow the closed read-authorization enum."""
    if access == "verified":
        return "verified"
    return "restricted"


def describe_state(state: VerificationState) -> str:
    """Narrow the closed verification-state enum."""
    if state == "answerable":
        return "answerable"
    if state in ("none", "issuing", "checking"):
        return "progressing"
    return "settled"


async def journey(client: ConversationsClient) -> list[str]:
    """Await all eight published operations and read every declared member."""
    lines: list[str] = []

    started = await client.start_conversation(idempotency_key=START_KEY)
    conversation_id: str = started.conversation_id
    created_at: str = started.created_at
    lines.append(f"start {conversation_id} {created_at}")

    receipt: MessageReceipt = await client.send_message(
        conversation_id=conversation_id,
        client_message_id=CLIENT_MESSAGE_ID,
        text="I cannot sign in.",
    )
    receipt_status: ReceiptStatus = receipt.status
    lines.append(f"send {receipt.message_id} {receipt.accepted_at} {receipt_status}")

    state = await client.get_conversation(conversation_id=conversation_id)
    access: ConversationAccess = state.access
    verification: VerificationState = state.verification_state
    lines.append(f"read {describe_access(access)} {describe_state(verification)}")

    challenge: Challenge | None = state.challenge
    if challenge is not None:
        lines.append(f"challenge {challenge.challenge_id} {challenge.expires_at}")
        answerable = verification == "answerable"
        lines.append(f"answerable {answerable}")
    submission: str | None = state.retry_submission_id
    lines.append("submission " + ("none" if submission is None else submission))

    handoff: ConversationHandoff | None = state.handoff
    if handoff is None:
        lines.append("handoff none")
    else:
        lines.append(f"handoff {describe_handoff(handoff.status)}")

    replay: MessageReceipt = await client.retry_message(
        conversation_id=conversation_id, client_message_id=CLIENT_MESSAGE_ID
    )
    lines.append(f"retry {replay.client_message_id} {replay.message_id}")

    page: MessagePage = await client.list_messages(
        conversation_id=conversation_id, limit=50
    )
    messages: tuple[ConversationMessage, ...] = page.messages
    cursor: str | None = page.next_cursor
    lines.append("cursor last" if cursor is None else f"cursor {cursor}")
    first: ConversationMessage = messages[0]
    role: MessageRole = first.role
    lines.append(f"message {first.message_id} {role} {first.created_at}")
    for message in messages:
        lines.append(f"walk {message.message_id} {describe_role(message.role)}")

    verdict: VerificationResult = await client.submit_verification(
        conversation_id=conversation_id,
        challenge_id=CHALLENGE_ID,
        submission_id=SUBMISSION_ID,
        code="482913",
    )
    lines.append(f"submit {describe_outcome(verdict.outcome)}")

    replayed: VerificationResult = await client.retry_verification(
        conversation_id=conversation_id,
        challenge_id=CHALLENGE_ID,
        submission_id=SUBMISSION_ID,
    )
    lines.append(f"replay {describe_outcome(replayed.outcome)}")

    result: HandoffResult = await client.request_handoff(conversation_id=conversation_id)
    lines.append(f"handoff {result.status}")
    return lines


def describe_role(role: MessageRole) -> str:
    """Narrow the closed message-role enum."""
    if role == "customer":
        return "customer"
    if role == "assistant":
        return "assistant"
    return "adviser"


async def refusals(client: ConversationsClient) -> list[Refusal]:
    """Every failure is one typed record of the same five safe members."""
    rows: list[Refusal] = []
    try:
        await client.send_message(
            conversation_id=CONVERSATION_ID,
            client_message_id=CLIENT_MESSAGE_ID,
            text="A second turn.",
        )
    except ConversationsInputError as error:
        rows.append(_refusal(error, "input"))
    except ConversationsAbortError as error:
        rows.append(_refusal(error, "abort"))
    except ConversationsNetworkError as error:
        rows.append(_refusal(error, "network"))
    except ConversationsResponseError as error:
        rows.append(_refusal(error, "response"))
    except ConversationsError as error:
        code: str = error.code
        if code == "turn_pending":
            rows.append(_refusal(error, code))
        else:
            rows.append(_refusal(error, "other"))
    return rows


def _refusal(error: ConversationsError, label: str) -> Refusal:
    """Read the bounded public failure members without touching any body."""
    operation: str | None = error.operation
    return (
        label,
        error.status,
        operation,
        error.retry_after_seconds,
        error.commit_unknown,
    )


async def main() -> int:
    """Enter one client and run both typed paths."""
    async with ConversationsClient(
        base_url=BASE_URL, token=TOKEN, subject=SUBJECT
    ) as client:
        lines = await journey(client)
        rows = await refusals(client)
    return len(lines) + len(rows)


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
