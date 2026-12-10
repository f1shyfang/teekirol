"""The framed control channel between the supervisor and one worker.

The channel is an `AF_UNIX` `SOCK_SEQPACKET` socket pair created before the sandbox starts,
so the supervisor keeps one end and the worker inherits the other. Each datagram carries
exactly one JSON document and nothing is ever streamed, so a truncated, short-read or
merged frame is detectable instead of silently shifting the protocol.

Exactly one descriptor ever crosses the channel: the seccomp user-notification listener,
on the worker's first frame. Later frames that arrive with a descriptor are a protocol
error, and the descriptor is closed rather than adopted. Every received descriptor is
closed on every path except the single listener the supervisor validated, so a peer cannot
leak descriptors into the supervisor.
"""

from __future__ import annotations

import array
import json
import os
import socket
from typing import Any

MAX_FRAME_BYTES = 64 * 1024
MAX_FRAME_DESCRIPTORS = 1
MSG_CTRUNC = 0x08
MSG_TRUNC = 0x20


class ProtocolError(RuntimeError):
    """The peer sent something that is not a bounded, well-formed JSON frame.

    `received` is how many datagram bytes the peer actually spent, so a refused frame still
    counts against the aggregate output bound instead of disappearing from the accounting.
    """

    def __init__(self, message: str, *, received: int = 0) -> None:
        super().__init__(message)
        self.received = received


def _encode(frame: dict[str, Any]) -> bytes:
    if not isinstance(frame, dict):
        raise ProtocolError("an outgoing frame must be an object")
    payload = json.dumps(frame, separators=(",", ":")).encode("utf-8")
    if len(payload) > MAX_FRAME_BYTES:
        raise ProtocolError("outgoing frame exceeds the frame bound")
    return payload


def send_frame(sock: socket.socket, frame: dict[str, Any]) -> int:
    payload = _encode(frame)
    sent = sock.sendmsg([payload])
    if sent != len(payload):
        raise ProtocolError("outgoing frame was only partly sent")
    return sent


def send_raw(sock: socket.socket, payload: bytes) -> int:
    """Send one datagram of arbitrary bytes over the approved control descriptor.

    `sendmsg` on the existing channel, never `send`/`sendto`: the reviewed syscall allowlist
    has no `sendto`, so a test seam that used the socket method would be refused by the
    sandbox and look like a containment violation instead of the protocol fault it is.
    """
    sent = sock.sendmsg([payload])
    if sent != len(payload):
        raise ProtocolError("raw frame was only partly sent")
    return sent


def send_frame_with_fd(sock: socket.socket, frame: dict[str, Any], fd: int) -> int:
    payload = _encode(frame)
    handle = array.array("i", [fd])
    sent = sock.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, handle.tobytes())])
    if sent != len(payload):
        raise ProtocolError("outgoing frame was only partly sent")
    return sent


def _close_all(descriptors: list[int]) -> None:
    for descriptor in descriptors:
        try:
            os.close(descriptor)
        except OSError:
            pass


def recv_frame(sock: socket.socket, *, allow_descriptors: int = 0) -> tuple[dict[str, Any], list[int], int]:
    """Return the frame, its descriptors and the bytes consumed.

    `allow_descriptors` is 1 only for the worker's first frame. Any other descriptor
    delivery, ancillary truncation, payload truncation or malformed envelope raises, and
    no descriptor is left open.
    """
    descriptor, _descriptors, flags, _address = socket.recv_fds(sock, MAX_FRAME_BYTES, MAX_FRAME_DESCRIPTORS)
    received = [int(item) for item in (_descriptors or [])]
    consumed = len(descriptor)

    def _refuse(message: str) -> ProtocolError:
        return ProtocolError(message, received=consumed)

    try:
        if flags & MSG_CTRUNC:
            raise _refuse("incoming ancillary data was truncated")
        if flags & MSG_TRUNC:
            raise _refuse("incoming frame was truncated")
        if len(received) > allow_descriptors:
            raise _refuse("incoming frame carried an unexpected descriptor")
        if not descriptor:
            raise EOFError("peer closed the control channel")
        if consumed > MAX_FRAME_BYTES:
            raise _refuse("incoming frame exceeds the frame bound")
        try:
            frame = json.loads(descriptor.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise _refuse("incoming frame is not JSON") from error
        if not isinstance(frame, dict) or not isinstance(frame.get("op"), str):
            raise _refuse("incoming frame is not an operation document")
    except BaseException:
        _close_all(received)
        raise
    return frame, received, consumed
