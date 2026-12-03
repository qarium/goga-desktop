"""Single accepted Exa TLS byte stream for a dedicated network-none guest."""
import os
import select
import socket
import sys
import time

ROLE = "exa-v1"
PORT = 19730
LIFETIME = 28
BLOCK = 16384
PENDING = 32768
GUEST_LIMIT = 65536
HOST_LIMIT = 524288
READY = b"GOGA_EXA_RELAY_READY_V1\n"
OPEN = b"GOGA_EXA_RELAY_OPEN_V1\n"


def bridge(peer, deadline):
    os.set_blocking(0, False)
    os.set_blocking(1, False)
    peer.setblocking(False)
    guest_open = host_open = True
    write_shutdown = False
    to_host, to_guest = bytearray(), bytearray()
    guest_total = host_total = 0
    while guest_open or host_open or to_guest or to_host:
        if not host_open and not to_guest and not write_shutdown:
            peer.shutdown(socket.SHUT_WR)
            write_shutdown = True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return 1
        readers = ([peer] if guest_open and len(to_host) < PENDING else [])
        readers += ([0] if host_open and len(to_guest) < PENDING else [])
        writers = ([1] if to_host else []) + ([peer] if to_guest else [])
        r, w, _ = select.select(readers, writers, [], remaining)
        if peer in r:
            data = peer.recv(min(BLOCK, PENDING - len(to_host)))
            guest_open = bool(data)
            guest_total += len(data)
            if guest_total > GUEST_LIMIT:
                return 1
            to_host.extend(data)
        if 0 in r:
            data = os.read(0, min(BLOCK, PENDING - len(to_guest)))
            host_open = bool(data)
            host_total += len(data)
            if host_total > HOST_LIMIT:
                return 1
            to_guest.extend(data)
        if 1 in w:
            del to_host[:os.write(1, to_host)]
        if peer in w:
            del to_guest[:peer.send(to_guest)]
    return 0


def main():
    if sys.argv[1:] != [ROLE]:
        return 1
    deadline = time.monotonic() + LIFETIME
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", PORT))
            listener.listen(1)
            os.write(2, READY)
            readable, _, _ = select.select([listener, 0], [], [], LIFETIME)
            if listener not in readable or 0 in readable:
                return 1
            peer, _ = listener.accept()
        with peer:
            os.write(2, OPEN)
            return bridge(peer, deadline)
    except OSError:
        # No diagnostics or local data are ever written into either stream.
        return 1


if __name__ == "__main__":
    sys.exit(main())
