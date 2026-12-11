#!/usr/bin/env python3
"""Async support-conversation example (preview skeleton).

Intended journey, mirroring the installed quickstart: enter the async client with one
origin/credential/subject tuple, start one conversation under a retained idempotency
key, send one message under a retained client message id, keep the receipt, answer an
existing challenge with a retained challenge/submission pair, page through authorized
messages, and request an adviser only when the caller explicitly decides to. Recovery is
caller-directed: the same scoped key for a lost start, the bodyless message retry for a
lost send, the bodyless verification retry for a lost proof, and the same requested
handoff status on an intentional replay.

This file ships as package data and in the sdist as the declared example path. Its
runnable body is delivered with the client and quickstart batches, so it refuses to run
today instead of demonstrating behaviour that does not exist yet. Message text and proof
are read from stdin at run time and never from argv, the environment or a file.
"""

from __future__ import annotations

import sys

PENDING = "example body arrives with the client and quickstart batches"


async def main() -> int:
    """Placeholder entry point; the runnable journey lands with the client batch."""
    print(PENDING, file=sys.stderr)
    return 75


if __name__ == "__main__":
    raise SystemExit(75)
