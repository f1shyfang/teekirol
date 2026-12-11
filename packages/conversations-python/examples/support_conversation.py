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
the proof prompt's echo is disabled through ``termios`` and the exact settings are
kept until restoration succeeds; the code is handed to the submission call only
once restoration is confirmed. When the platform or the terminal cannot do that,
the example exits 1 rather than reading a proof code in clear text or submitting
one it could not protect, and a terminal that cannot be restored is reported with
a fixed diagnostic instead of a traceback.

At an interactive terminal both prompts read through one nonblocking reader that
the running event loop watches, so neither prompt blocks the loop and a line typed
ahead is kept for the next prompt. One interrupt at either prompt therefore ends
that read, restores the terminal in the same protected window and exits 1 with one
fixed sentence instead of a traceback; a code read but not confirmed restored is
discarded and never submitted. Piped input keeps the plain ``sys.stdin`` read it
always had.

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

from teekirol_conversations import (
    ConversationState,
    ConversationsClient,
    ConversationsError,
    MessageReceipt,
    VerificationOutcome,
    VerificationResult,
)
from teekirol_conversations._terminal import (
    RESTORE_FAILED_MESSAGE,
    UNAVAILABLE_MESSAGE,
    InputUnavailable,
    LineReader,
    ProtectedTerminal,
    TerminalUnavailable,
)
from teekirol_conversations.validation import (
    MAX_MESSAGE_TEXT_UTF16_UNITS,
    MAX_VERIFICATION_CODE_UTF16_UNITS,
    require_bounded_text,
)

#: A pending assistant turn can settle after the receipt, so poll a bounded number
#: of times with a fixed delay instead of failing on the first read.
POLL_ATTEMPTS = 6
POLL_DELAY_SECONDS = 0.5

#: The one bounded sentence a single interrupt prints. It names no input, no
#: descriptor and no operating-system message, and it is not a traceback.
INTERRUPTED_MESSAGE = "stopped: interrupted"

#: Longest admitted interactive line, in bytes, before the SDK's own bound applies.
#: It is four bytes per admitted UTF-16 unit, so no line the documented limits
#: accept can ever reach it, and it keeps a stream without a newline bounded.
_MAX_INPUT_BYTES = 4 * MAX_MESSAGE_TEXT_UTF16_UNITS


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


def _standard_descriptor() -> int:
    """The one descriptor both prompts are read from."""
    try:
        return sys.stdin.fileno()
    except (AttributeError, ValueError, OSError):
        raise SystemExit(UNAVAILABLE_MESSAGE) from None


def open_reader() -> LineReader | None:
    """The one interactive reader both prompts share, or ``None`` for piped input.

    A pipe keeps the plain ``sys.stdin`` read the example always had. At an
    interactive terminal both prompts read through one reader that watches the
    descriptor on the running event loop instead of blocking inside ``readline``,
    so one interrupt, a cancellation or an end of input reaches the prompt at
    once, and its buffer keeps a line typed ahead for the next prompt. To read,
    the descriptor is switched to nonblocking and its original setting is
    restored when the reader is closed; one that cannot be watched ends the
    example with a fixed exit 1 rather than a read that could outlive it.
    """
    if not _interactive():
        return None
    try:
        return LineReader(_standard_descriptor(), sys.stderr, _MAX_INPUT_BYTES)
    except InputUnavailable as failure:
        raise SystemExit(failure.reason) from None


async def read_line(prompt: str, reader: LineReader | None) -> str | None:
    """Read one line from standard input, keeping any queued later lines."""
    if reader is None:
        print(prompt, end="", file=sys.stderr, flush=True)
        line = sys.stdin.readline()
        if not line:
            return None
        return line.rstrip("\n")
    try:
        return await reader.read_line(prompt)
    except InputUnavailable as failure:
        raise SystemExit(failure.reason) from None


def accept_proof(line: str | None) -> str | None:
    """Judge one proof line by the SDK's own rule, inside the hidden window.

    The rule is the SDK's, not a local imitation of it: the UTF-16 bound is
    measured first and the blank test then uses ECMAScript whitespace over the
    exact string, so a line a local ``str.strip`` would call empty is still a
    proof the SDK submits verbatim, and a line accepted here is exactly a line the
    submission call accepts. End of input stays ``None``; an invalid line keeps
    the SDK's own local failure, which names the field and never the value.
    """
    if line is None:
        return None
    return require_bounded_text(line, "code", MAX_VERIFICATION_CODE_UTF16_UNITS)


async def read_proof(reader: LineReader | None) -> str | None:
    """Read one proof line with echo off at a terminal, and never echo it.

    Piped input is never echoed, so it needs no terminal control. At an
    interactive terminal echo must be disabled *before* the read; if that is not
    possible the example stops with exit 1 instead of reading in clear text. The
    saved settings stay saved until restoration succeeds, and the line is judged
    by :func:`accept_proof` *inside* that window, so a usable code is returned
    only after that confirmation: a terminal that cannot be repaired is a fixed
    exit 1, never a traceback and never a submission. Only end of input keeps a
    ``None`` outcome that a terminal fault cannot replace; a line the SDK refuses
    fails locally the way the submission call would. The read itself is the
    shared reader's own awaited line, so no blocking call sits in this window: one
    interrupt or cancellation reaches this ``finally`` at once. The nested
    ``finally`` runs on every path, including a setup call that failed after
    changing the attributes, an interrupted read and a cancelled task, so
    teardown repairs the terminal without ever releasing input.
    """
    prompt = "verification code (not echoed): "
    if reader is None:
        # Piped input is never echoed, so it needs no terminal control and no
        # hidden window: the line is read exactly as it always was.
        return await read_line(prompt, None)
    protection = ProtectedTerminal(_standard_descriptor())
    accepted: str | None = None
    restored = False
    try:
        try:
            protection.hide()
            accepted = accept_proof(await read_line(prompt, reader))
        finally:
            restored = protection.restore()
            if not restored:
                # Bounded final repair on every path. It can put the terminal
                # back, and it can never authorize the code that was read.
                protection.cleanup()
    except TerminalUnavailable:
        # The attributes may already have changed before that error; the repair
        # above already ran, and nothing was read.
        raise SystemExit(UNAVAILABLE_MESSAGE) from None
    if accepted is None:
        # No usable code was read, so no terminal fault can change that outcome.
        return None
    if not restored:
        raise SystemExit(RESTORE_FAILED_MESSAGE)
    return accepted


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
    """Run one journey, owning the one interactive reader it opened.

    The reader is opened and closed inside this coroutine, so a caller that
    cancels ``main`` directly still restores the descriptor: the cancellation
    unwinds this ``finally`` in the running loop before it leaves ``asyncio``.
    """
    reader = open_reader()
    try:
        return await _run_journey(reader)
    finally:
        if reader is not None:
            reader.close()


async def _run_journey(reader: LineReader | None) -> int:
    """Run one journey; ``reader`` is the one interactive reader, or ``None``."""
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

        text = await read_line("message text: ", reader)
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
            code = await read_proof(reader)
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
    try:
        exit_code = asyncio.run(main())
    except KeyboardInterrupt:
        # The first SIGINT cancels ``main`` and only then surfaces here, so that
        # cancellation has already run the prompt's restoration and ``main``'s
        # close of the reader. One fixed sentence and exit 1 are the whole
        # outcome: no traceback, no further input and no submission.
        print(INTERRUPTED_MESSAGE, file=sys.stderr)
        exit_code = 1
    raise SystemExit(exit_code)
