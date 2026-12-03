#!/usr/local/bin/python3 -I
"""Native OpenCode shell argv carrier. It cannot launch or evaluate commands."""

import os
from pathlib import Path
import re
import select
import socket
import stat
import struct
import sys

CONTROL = Path("/lab/control")
SOCKET = CONTROL / "shell.sock"
WORKSPACE = "/lab/project"
NONCE_ENV = "GOGA_OPENCODE_SHELL_CARRIER_NONCE"
UID = 65532
READY = b"GOGA_OC_SHELL_READY_V1\n"
DENIED = 125
MAX_COMMAND = 16384
MAX_OUTPUT = 2 * 1024 ** 2
# Five framing bytes per output chunk; pathological single-byte chunks are
# bounded as well as the already bounded payload handled by the shim.
MAX_WIRE = 6 * MAX_OUTPUT + 6
MAX_PENDING = 32768


def get_exact(peer, size):
    result = bytearray()
    while len(result) < size:
        data = peer.recv(size - len(result))
        if not data:
            raise EOFError()
        result.extend(data)
    return bytes(result)


def write_all(fd, buffer):
    data = memoryview(buffer)
    while data:
        wrote = os.write(fd, data)
        if not wrote:
            raise EOFError()
        data = data[wrote:]


def command_body(value):
    command = value.encode("utf-8")
    if not 1 <= len(command) <= MAX_COMMAND or b"\x00" in command:
        raise ValueError()
    return command


def check_socket(endpoint):
    node = endpoint.lstat()
    if not stat.S_ISSOCK(node.st_mode) or node.st_uid != os.getuid() or node.st_mode & 0o077:
        raise ValueError()
    return node


def shell_shim(endpoint, command, nonce):
    if not re.fullmatch(r"[a-f0-9]{64}", nonce or "", flags=re.ASCII):
        return DENIED
    body = command_body(command)
    check_socket(endpoint)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(5)
        peer.connect(str(endpoint))
        peer.sendall(struct.pack("!I", len(body)) + bytes.fromhex(nonce) + body)
        peer.settimeout(None)  # A running approved shell has no response deadline.
        total = 0
        while True:
            kind, size = struct.unpack("!BI", get_exact(peer, 5))
            if kind == 3:
                return get_exact(peer, 1)[0] if size == 1 else DENIED
            total += size
            if kind not in (1, 2) or size < 1 or total > MAX_OUTPUT:
                return DENIED
            while size:
                data = get_exact(peer, min(size, 8192))
                size -= len(data)
                write_all(kind, data)


def unlink_owned(endpoint, owner):
    try:
        target = check_socket(endpoint)
        if target.st_dev == owner.st_dev and target.st_ino == owner.st_ino:
            endpoint.unlink()
    except FileNotFoundError:
        pass


def forward_reply(peer):
    os.set_blocking(0, False)
    peer.setblocking(False)
    active = True
    pending = bytearray()
    total = 0
    while active or pending:
        reads = ([0] if active and len(pending) < MAX_PENDING else []) + [peer]
        readable, writable, _ = select.select(reads, [peer] if pending else [], [])
        if 0 in readable:
            data = os.read(0, min(MAX_PENDING - len(pending), 8192))
            active = bool(data)
            total += len(data)
            if total > MAX_WIRE:
                return DENIED
            pending.extend(data)
        if peer in writable:
            sent = peer.send(pending)
            if not sent:
                return DENIED
            del pending[:sent]
        if peer in readable:
            # Native shim has no further outbound messages. An extra byte
            # or user cancellation closes the entire one-shot attachment.
            peer.recv(1)
            return 0 if not active and not pending else DENIED
    return 0


def relay(endpoint):
    os.umask(0o077)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(endpoint))  # Don't unlink existing or unowned sockets.
        owner = check_socket(endpoint)
        try:
            listener.listen(1)
            write_all(1, READY)
            readable, _, _ = select.select([listener, 0], [], [], 40)
            if listener not in readable or 0 in readable:
                return DENIED
            peer, _ = listener.accept()
        finally:
            unlink_owned(endpoint, owner)
    with peer:
        peer.settimeout(5)
        header = get_exact(peer, 4)
        count, = struct.unpack("!I", header)
        if not 1 <= count <= MAX_COMMAND:
            return DENIED
        token = get_exact(peer, 32)
        command = get_exact(peer, count)
        if command_body(command.decode("utf-8", "strict")) != command:
            return DENIED
        write_all(1, header + token + command)
        return forward_reply(peer)


def main():
    try:
        info = CONTROL.lstat()
        if (sys.platform != "linux" or os.geteuid() != UID or info.st_uid != UID or
                not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077 or
                CONTROL.resolve(strict=True) != CONTROL):
            return DENIED
        if sys.argv[1:] == ["--relay"]:
            return relay(SOCKET)
        if len(sys.argv) == 3 and sys.argv[1] == "-c" and os.getcwd() == WORKSPACE:
            return shell_shim(SOCKET, sys.argv[2], os.environ.get(NONCE_ENV))
    except (OSError, ValueError, EOFError):
        pass
    return DENIED


if __name__ == "__main__":
    sys.exit(main())
