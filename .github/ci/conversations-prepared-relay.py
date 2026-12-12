"""Bridge one prepared-recovery PostgreSQL port across a loopback-only boundary, and gate its inputs.

    python3 conversations-prepared-relay.py outside <absolute-socket> <port>
    python3 conversations-prepared-relay.py inside  <absolute-socket> <port>
    python3 conversations-prepared-relay.py acl <tree|file|socket> <path>...

One file, two roles. `outside` runs on the host: it listens on the private Unix socket the launcher
names and connects to `127.0.0.1:<port>`. `inside` runs in the boundary the launcher built: it
listens on `127.0.0.1:<port>` and connects to that same socket. `<port>` is the one validated decimal
the launcher passes — no other endpoint is read, defaulted or guessed, so the only thing that crosses
the socket is the caller's own PostgreSQL port.

Forwarding is bounded in both directions: at most `CONNECTION_LIMIT` connections at once, a backlog of
`BACKLOG`, a `BUFFER_BYTES` read buffer, an `IDLE_SECONDS` silence and a `CONNECTION_SECONDS` lifetime.
Every failure closes the pair rather than growing a buffer. Nothing is logged: a byte count, an
address or a connection error would be a fact about a credential-bearing stream, so the launcher keeps
this process's own output private.

`acl` is the one host-side permission step the launcher has. The runner has no `setfacl` executable,
but the kernel does have POSIX ACLs and libacl is installed, so the three texts the lane needs are
applied through `acl_from_text` + `acl_set_file` + `acl_free`. The owner keeps its access, the
confined uid gets exactly the read — or, for the one socket, read and write — it needs, and the group
class is closed to everybody else. Any failure exits 3: a boundary whose inputs cannot be gated is a
boundary this lane declines to enter, never one it widens.

    tree    u::rwx,u:65532:r-x,g::---,m::r-x,o::---     one input directory
    file    u::rw-,u:65532:r--,g::---,m::r--,o::---     one file mounted on its own
    socket  u::rw-,u:65532:rw-,g::---,m::rw-,o::---     the one socket both halves use

A `tree` walk applies the directory text to every directory and every executable, and the file text to
every plain file. Symlinks are left alone: a link carries no access of its own, and the target inside
the same tree is visited itself.
"""
import asyncio
import ctypes
import os
import sys

CONNECTION_LIMIT = 16
BACKLOG = 8
BUFFER_BYTES = 65536
IDLE_SECONDS = 120.0
CONNECTION_SECONDS = 900.0

ACL_TYPE_ACCESS = 0x8000
ACL_TEXTS = {
    "tree": b"u::rwx,u:65532:r-x,g::---,m::r-x,o::---",
    "file": b"u::rw-,u:65532:r--,g::---,m::r--,o::---",
    "socket": b"u::rw-,u:65532:rw-,g::---,m::rw-,o::---",
}

active = 0


async def copy(reader, writer):
    try:
        while True:
            chunk = await asyncio.wait_for(reader.read(BUFFER_BYTES), IDLE_SECONDS)
            if not chunk:
                break
            writer.write(chunk)
            await writer.drain()
        if writer.can_write_eof():
            writer.write_eof()
    except (BrokenPipeError, ConnectionError, asyncio.TimeoutError, TimeoutError):
        pass


async def bridge(reader, writer, connect):
    try:
        peer_reader, peer_writer = await connect()
        try:
            await asyncio.gather(copy(reader, peer_writer), copy(peer_reader, writer))
        finally:
            peer_writer.close()
    except (BrokenPipeError, ConnectionError, asyncio.TimeoutError, TimeoutError):
        pass
    finally:
        writer.close()


async def handle(reader, writer, connect):
    """One connection, counted, bounded in time and refused past `CONNECTION_LIMIT`."""
    global active
    if active >= CONNECTION_LIMIT:
        writer.close()
        return
    active += 1
    try:
        await asyncio.wait_for(bridge(reader, writer, connect), CONNECTION_SECONDS)
    except (asyncio.TimeoutError, TimeoutError):
        pass
    finally:
        active -= 1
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

        server = await asyncio.start_unix_server(
            lambda r, w: handle(r, w, connect), path, backlog=BACKLOG, limit=BUFFER_BYTES
        )
    elif mode == "inside":

        async def connect():
            return await asyncio.open_unix_connection(path)

        server = await asyncio.start_server(
            lambda r, w: handle(r, w, connect),
            "127.0.0.1",
            port,
            backlog=BACKLOG,
            limit=BUFFER_BYTES,
        )
    else:
        raise SystemExit(2)
    async with server:
        await server.serve_forever()


def acl_library():
    """libacl, the only ACL implementation this runner has: there is no setfacl executable."""
    for name in ("libacl.so.1", "libacl.so"):
        try:
            return ctypes.CDLL(name, use_errno=True)
        except OSError:
            continue
    raise SystemExit(3)


def acl_targets(kind, path):
    """The `(kind, path)` pairs one argument names, each with the text that decides its access."""
    if kind == "tree":
        yield "tree", path
        for current, directories, files in os.walk(path):
            for name in list(directories):
                full = os.path.join(current, name)
                if os.path.islink(full):
                    directories.remove(name)
                    continue
                yield "tree", full
            for name in files:
                full = os.path.join(current, name)
                if os.path.islink(full):
                    continue
                mode = os.lstat(full).st_mode
                yield ("tree" if mode & 0o111 else "file"), full
        return
    yield kind, path


def apply_acl(kind, paths):
    library = acl_library()
    library.acl_from_text.argtypes = [ctypes.c_char_p]
    library.acl_from_text.restype = ctypes.c_void_p
    library.acl_set_file.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]
    library.acl_set_file.restype = ctypes.c_int
    library.acl_free.argtypes = [ctypes.c_void_p]
    library.acl_free.restype = ctypes.c_int
    parsed = {}
    try:
        for path in paths:
            if not os.path.lexists(path):
                raise SystemExit(3)
            for text_kind, target in acl_targets(kind, path):
                acl = parsed.get(text_kind)
                if acl is None:
                    acl = library.acl_from_text(ACL_TEXTS[text_kind])
                    if not acl:
                        raise SystemExit(3)
                    parsed[text_kind] = acl
                if library.acl_set_file(os.fsencode(target), ACL_TYPE_ACCESS, acl) != 0:
                    raise SystemExit(3)
    finally:
        for acl in parsed.values():
            library.acl_free(acl)


if __name__ == "__main__":
    arguments = sys.argv[1:]
    if arguments[:1] == ["acl"]:
        if len(arguments) < 3 or arguments[1] not in ACL_TEXTS:
            raise SystemExit(2)
        apply_acl(arguments[1], arguments[2:])
        raise SystemExit(0)
    if len(arguments) != 3:
        raise SystemExit(2)
    asyncio.run(main(arguments[0], arguments[1], port_of(arguments[2])))
