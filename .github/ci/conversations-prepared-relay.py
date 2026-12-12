"""Bridge one prepared-recovery PostgreSQL port across the loopback-only boundary.

    python3 conversations-prepared-relay.py outside <absolute-socket> <port>
    python3 conversations-prepared-relay.py inside  <absolute-socket> <port>

One file, two processes. `outside` runs on the host: it listens on the private Unix socket the
launcher names and connects to `127.0.0.1:<port>`. `inside` runs in the boundary the launcher
built: it listens on `127.0.0.1:<port>` and connects to that same socket. `<port>` is the one
validated decimal the launcher passes — no other endpoint is read, defaulted or guessed, so the
only thing that crosses the socket is the caller's own PostgreSQL port.

Forwarding is bounded in both directions and every failure closes the pair rather than growing a
buffer. Nothing is logged: a byte count, an address or a connection error would be a fact about a
credential-bearing stream, so the launcher keeps this process's own output private.
"""
import asyncio
import sys


async def copy(reader, writer):
    try:
        while chunk := await reader.read(65536):
            writer.write(chunk)
            await writer.drain()
        if writer.can_write_eof():
            writer.write_eof()
    except (BrokenPipeError, ConnectionError):
        pass


async def bridge(reader, writer, connect):
    try:
        peer_reader, peer_writer = await connect()
        try:
            await asyncio.gather(copy(reader, peer_writer), copy(peer_reader, writer))
        finally:
            peer_writer.close()
    except (BrokenPipeError, ConnectionError):
        pass
    finally:
        writer.close()


def port_of(value):
    """The single decimal port the launcher validated; anything else is a refusal, not a default."""
    if not value.isdecimal() or value != value.lstrip("0") or not 1 <= int(value) <= 65535:
        raise SystemExit(2)
    return int(value)


async def main(mode, path, port):
    if mode == "outside":

        async def connect():
            return await asyncio.open_connection("127.0.0.1", port)

        server = await asyncio.start_unix_server(lambda r, w: bridge(r, w, connect), path)
    elif mode == "inside":

        async def connect():
            return await asyncio.open_unix_connection(path)

        server = await asyncio.start_server(lambda r, w: bridge(r, w, connect), "127.0.0.1", port)
    else:
        raise SystemExit(2)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    arguments = sys.argv[1:]
    if len(arguments) != 3:
        raise SystemExit(2)
    asyncio.run(main(arguments[0], arguments[1], port_of(arguments[2])))
