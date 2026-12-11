#!/usr/bin/env python3
"""Runnable async example: one support conversation with caller-owned IDs.

Run it inside an active environment where ``teekirol-conversations`` is installed,
against a loopback fixture or a partner origin::

    TEEKIROL_URL=http://127.0.0.1:8080 \\
    TEEKIROL_TOKEN=tkc_... \\
    TEEKIROL_SUBJECT=partner-alias_9f3c2a \\
    python examples/support_conversation.py

This example keeps its identifiers in memory only and creates no journal, so it
cannot itself be resumed. The shipped console script is the durable path: it
journals each step under one private attempt directory, and *that* quickstart-owned
journal continues after an interruption with::

    teekirol-conversations-quickstart --resume /path/to/attempt.json

An ambiguity in this example is therefore reported, not resumed: it names the IDs
to keep, exits 75 and leaves the manual recovery to the caller.

Message text and the proof code are read from standard input and never from argv,
the environment or a file. Piped input is never echoed. At an interactive terminal
the proof prompt's echo is disabled through ``termios`` and restored when the read
finishes, fails or is interrupted; when the platform or the terminal cannot do
that, the example exits 1 rather than reading a proof code in clear text.

Every identifier belongs to the caller and is retained *before* the await that may
consume it, so an interrupted step is recoverable in the documented way:

* a lost start repeats the identical ``idempotency_key``;
* a lost send is recovered only with ``retry_message`` under the same client
  message id, and the text is never sent again;
* a lost proof is recovered only with ``retry_verification`` for the same
  challenge and submission pair, and the code is never sent again.

The flow below reports the recovery it needs instead of retrying a write on its
own. The two recovery helpers are the whole authorized recovery; call them from
your own retry path with the IDs the report names, or run the console script with
``--state PATH`` when you want the journaled attempt instead of this example.
"""

from __future__ import annotations

import asyncio
import os
import sys
import uuid

try:  # pragma: no cover - the guarded import only matters off POSIX terminals
    import termios
except ImportError:  # pragma: no cover - no POSIX terminal primitives here
    termios = None  # type: ignore[assignment]

from teekirol_conversations import (
    ConversationState,
    ConversationsClient,
    ConversationsError,
    MessageReceipt,
    VerificationOutcome,
    VerificationResult,
)

#: A pending assistant turn can settle after the receipt, so poll a bounded number
#: of times with a fixed delay instead of failing on the first read.
POLL_ATTEMPTS = 6
POLL_DELAY_SECONDS = 0.5

_PROTECTED_UNAVAILABLE = (
    "stopped: protected input is not available on this terminal"
)


async def retry_saved_message(
    client: ConversationsClient, conversation_id: str, client_message_id: str
) -> MessageReceipt:
    """Recover a saved send. This is the only retry for a client message id."""
    return await client.retry_message(
        conversation_id=conversation_id, client_message_id=client_message_id
    )


async def retry_saved_proof(
    client: ConversationsClient,
    conversation_id: str,
    challenge_id: str,
    submission_id: str,
) -> VerificationResult:
    """Recover a saved proof. This is the only retry for a submission pair."""
    return await client.retry_verification(
        conversation_id=conversation_id,
        challenge_id=challenge_id,
        submission_id=submission_id,
    )


def _interactive() -> bool:
    try:
        return bool(sys.stdin.isatty())
    except (AttributeError, ValueError, OSError):
        return False


def read_line(prompt: str) -> str | None:
    """Read one line from standard input, keeping any queued later lines."""
    print(prompt, end="", file=sys.stderr, flush=True)
    line = sys.stdin.readline()
    if not line:
        return None
    return line.rstrip("\n")


def read_proof() -> str | None:
    """Read one proof line with echo off at a terminal, and never echo it.

    Piped input is never echoed, so it needs no terminal control. At an
    interactive terminal echo must be disabled *before* the read; if that is not
    possible the example stops with exit 1 instead of reading in clear text.
    """
    prompt = "verification code (not echoed): "
    if not _interactive():
        return read_line(prompt)
    if termios is None:
        raise SystemExit(_PROTECTED_UNAVAILABLE)
    try:
        descriptor = sys.stdin.fileno()
        previous = termios.tcgetattr(descriptor)
    except (AttributeError, OSError, ValueError, termios.error):
        raise SystemExit(_PROTECTED_UNAVAILABLE) from None
    hidden = list(previous)
    hidden[3] &= ~termios.ECHO
    try:
        termios.tcsetattr(descriptor, termios.TCSANOW, hidden)
    except (OSError, ValueError, termios.error):
        raise SystemExit(_PROTECTED_UNAVAILABLE) from None
    try:
        return read_line(prompt)
    finally:
        try:
            termios.tcsetattr(descriptor, termios.TCSANOW, previous)
        except (OSError, ValueError, termios.error):
            pass


async def read_settled_state(
    client: ConversationsClient, conversation_id: str
) -> ConversationState:
    """Poll the conversation a bounded number of times until a step is possible.

    Verified access with verification still ``checking`` is not settled: the
    transcript is already readable, so the poll continues until the check finishes
    or the attempts run out, and the caller then reads the page it is entitled to.
    """
    state = await client.get_conversation(conversation_id=conversation_id)
    for attempt in range(POLL_ATTEMPTS):
        settled = (
            (state.access == "verified" and state.verification_state != "checking")
            or state.verification_state
            in {"answerable", "locked", "expired", "unavailable"}
            or state.handoff is not None
        )
        if settled:
            return state
        await asyncio.sleep(POLL_DELAY_SECONDS)
        state = await client.get_conversation(conversation_id=conversation_id)
    return state


async def submit_saved_proof(
    client: ConversationsClient,
    conversation_id: str,
    challenge_id: str,
    submission_id: str,
    code: str,
) -> VerificationOutcome:
    """Submit one code under a caller-owned submission id."""
    verdict = await client.submit_verification(
        conversation_id=conversation_id,
        challenge_id=challenge_id,
        submission_id=submission_id,
        code=code,
    )
    return verdict.outcome


def _paused(step: str, keep: str, recovery: str) -> SystemExit:
    """A bounded pause: which identifier to keep, and how to continue.

    This example writes no journal, so ``--resume`` is not the answer here. It
    reports the identifiers to keep and exits 75, the ambiguous-or-paused code,
    and leaves every retry to the caller.
    """
    print(
        f"paused: the {step} may have been committed; this example creates no"
        f" journal, so keep {keep} and {recovery}; do not resend",
        file=sys.stderr,
    )
    return SystemExit(75)


async def main() -> int:
    base_url = os.environ.get("TEEKIROL_URL", "")
    token = os.environ.get("TEEKIROL_TOKEN", "")
    subject = os.environ.get("TEEKIROL_SUBJECT", "")

    # Caller-owned identifiers, kept before the call that uses them.
    idempotency_key = str(uuid.uuid4())

    async with ConversationsClient(
        base_url=base_url, token=token, subject=subject
    ) as client:
        try:
            started = await client.start_conversation(
                idempotency_key=idempotency_key
            )
        except ConversationsError as error:
            if error.commit_unknown:
                raise _paused(
                    "start",
                    f"the idempotency key {idempotency_key}",
                    "repeat that identical key",
                ) from None
            raise
        conversation_id = started.conversation_id
        print(f"conversation {conversation_id}")

        text = read_line("message text: ")
        if text is None:
            print("fresh message text is required", file=sys.stderr)
            return 2
        client_message_id = str(uuid.uuid4())
        try:
            receipt = await client.send_message(
                conversation_id=conversation_id,
                client_message_id=client_message_id,
                text=text,
            )
        except ConversationsError as error:
            if error.commit_unknown:
                raise _paused(
                    "send",
                    f"the client message id {client_message_id}",
                    "recover with retry_saved_message and never resend the text",
                ) from None
            raise
        print(f"receipt {receipt.message_id} {receipt.status}")

        # The receipt is durable, so a still-pending turn is worth a bounded wait.
        state = await read_settled_state(client, conversation_id)
        if state.verification_state == "answerable" and state.challenge is not None:
            challenge_id = state.challenge.challenge_id
            submission_id = str(uuid.uuid4())
            code = read_proof()
            if code is None:
                print("fresh proof input is required", file=sys.stderr)
                return 2
            try:
                outcome = await submit_saved_proof(
                    client, conversation_id, challenge_id, submission_id, code
                )
            except ConversationsError as error:
                if error.commit_unknown:
                    raise _paused(
                        "proof",
                        f"challenge {challenge_id} and submission {submission_id}",
                        "recover with retry_saved_proof and never resend the code",
                    ) from None
                raise
            print(f"verification {outcome}")
            state = await read_settled_state(client, conversation_id)

        if state.access == "verified":
            page = await client.list_messages(
                conversation_id=conversation_id, limit=50
            )
            more = "" if page.next_cursor is None else " more"
            print(f"messages {len(page.messages)}{more}")
            return 0

        print(
            "assisted recovery required: no verified page is available"
            " and no challenge is answerable",
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    if len(sys.argv) > 1:
        print(
            "this example reads its configuration from the environment only",
            file=sys.stderr,
        )
        raise SystemExit(1)
    raise SystemExit(asyncio.run(main()))
