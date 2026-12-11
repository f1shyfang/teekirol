"""Separately expected-failing strict typing consumer for the installed SDK.

The provisional phase 5 typing gate runs ``mypy --strict`` on this file and
requires it to fail, with one diagnostic of each expected kind:

* an unknown keyword argument on a closed call;
* a wrong argument type;
* a mutation of a frozen record;
* assignment into the immutable message tuple.

Nothing here is executed: the module exists only to be type-checked, so it must
never be imported by a runtime lane.
"""

from __future__ import annotations

from teekirol_conversations import ConversationsClient, MessagePage

CONVERSATION_ID = "0b7f4a1e-9d65-4c1b-8f2a-3e4d5c6b7a89"
CLIENT_MESSAGE_ID = "5c8e2d40-1a3b-4f6c-9d7e-8b0a1c2d3e4f"


async def rejected(client: ConversationsClient, page: MessagePage) -> None:
    """Each statement below must be refused by the type checker."""
    await client.start_conversation(idempotency="not-a-key")
    await client.send_message(
        conversation_id=1,
        client_message_id=CLIENT_MESSAGE_ID,
        text="A second turn.",
    )
    page.messages[0] = page.messages[0]
    page.messages = ()
