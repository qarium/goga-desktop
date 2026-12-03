"""Guest-local inference-only HTTP endpoint over the Desktop stdio transport."""
import base64
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import queue
import re
import select
import socket
import sys
import threading

ROUTE = "/v1/responses"
GUEST_PORT = 18945
MAX_BODY = 2 * 1024 * 1024
MAX_FRAME = 4 * ((MAX_BODY + 2) // 3) + 4096
CHUNK = 8192
MAX_ACTIVE = 3
MEDIA = {"text/event-stream", "text/plain"}


def nonce_is_valid(nonce):
    return isinstance(nonce, str) and re.fullmatch(r"[a-f0-9]{64}", nonce) is not None


def encode(frame):
    return json.dumps(frame, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode() + b"\n"


def decode(line):
    def no_duplicates(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate key")
            result[key] = value
        return result
    if not line or len(line) > MAX_FRAME or not line.endswith(b"\n"):
        raise ValueError("invalid transport frame length")
    try:
        frame = json.loads(line, object_pairs_hook=no_duplicates)
    except (RecursionError, UnicodeError, ValueError):
        raise ValueError("invalid transport frame") from None
    if not isinstance(frame, dict):
        raise ValueError("non-object transport frame")
    return frame


def decode_bytes(value, limit):
    if not isinstance(value, str) or len(value) > 4 * ((limit + 2) // 3):
        raise ValueError("invalid payload length")
    result = base64.b64decode(value, validate=True)
    if len(result) > limit:
        raise ValueError("oversize payload")
    return result


def b64(data):
    return base64.b64encode(data).decode("ascii")


def send(stream, lock, frame):
    with lock:
        stream.write(encode(frame))
        stream.flush()


def guest():
    pending = {}
    lock, writer = threading.Lock(), threading.Lock()
    seq = 0
    closed = threading.Event()
    connections = threading.BoundedSemaphore(6)

    def from_host():
        try:
            while line := sys.stdin.buffer.readline(MAX_FRAME + 1):
                item = decode(line)
                rid = item.get("id")
                kind = item.get("kind")
                if type(rid) is not int or rid < 1:
                    raise ValueError("invalid stream identifier")
                expected = {
                    "head": {"kind", "id", "status", "media"},
                    "data": {"kind", "id", "body"},
                    "end": {"kind", "id"},
                }
                if kind not in expected or set(item) != expected[kind]:
                    raise ValueError("invalid host operation")
                with lock:
                    q = pending.get(rid) if type(rid) is int else None
                if q is not None:
                    q.put(item, timeout=1)
        except (OSError, ValueError, queue.Full):
            pass
        finally:
            closed.set()
            with lock:
                waiting = list(pending.values())
            for q in waiting:
                with suppress(queue.Full):
                    q.put_nowait({"kind":"end"})
            server.shutdown()

    def next_frame(q, conn):
        # Detect a cancelling HTTP client even when no SSE byte ever arrived.
        # A poll is not a model deadline; the response may take arbitrarily long.
        while not closed.is_set():
            try:
                return q.get(timeout=.25)
            except queue.Empty:
                if select.select([conn], [], [], 0)[0] and not conn.recv(
                    1, socket.MSG_PEEK | socket.MSG_DONTWAIT
                ):
                    raise OSError("HTTP client closed")
        raise OSError("stdio relay closed")

    class Server(ThreadingHTTPServer):
        daemon_threads = True

        def process_request(self, sock, address):
            if not connections.acquire(blocking=False):
                self.shutdown_request(sock)
                return
            try:
                super().process_request(sock, address)
            except BaseException:
                connections.release()
                raise

        def process_request_thread(self, sock, address):
            try:
                super().process_request_thread(sock, address)
            finally:
                connections.release()

        def handle_error(self, _request, _address):
            pass

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(12)

        def log_message(self, *_):
            pass

        def do_POST(self):
            nonlocal seq
            bearer = self.headers.get("Authorization", "")
            lengths = self.headers.get_all("Content-Length", [])
            good = (self.path == ROUTE and self.headers.get("Host") == f"127.0.0.1:{GUEST_PORT}"
                    and len(self.headers.get_all("Host", [])) == 1
                    and not self.headers.get_all("Origin") and not self.headers.get_all("Transfer-Encoding")
                    and len(self.headers.get_all("Content-Type", [])) == 1
                    and self.headers.get("Content-Type","").partition(";")[0].strip().lower() == "application/json"
                    and len(self.headers.get_all("Authorization",[])) == 1
                    and bearer.startswith("Bearer ") and nonce_is_valid(bearer[7:])
                    and len(lengths) == 1 and re.fullmatch(r"[0-9]{1,7}", lengths[0]))
            if not good or not 1 <= int(lengths[0]) <= MAX_BODY:
                return self.send_error(403)
            self.connection.settimeout(12)
            try:
                data = self.rfile.read(int(lengths[0]))
            except OSError:
                return
            if len(data) != int(lengths[0]):
                return self.send_error(400)
            self.connection.settimeout(None)
            q = queue.Queue(maxsize=96)
            with writer:  # Allocate and transmit in the same order.
                with lock:
                    if len(pending) >= MAX_ACTIVE:
                        return self.send_error(429)
                    seq += 1
                    rid = seq
                    pending[rid] = q
                request = {"kind":"request","id":rid,"nonce":bearer[7:],"body":b64(data)}
                sys.stdout.buffer.write(encode(request))
                sys.stdout.buffer.flush()
            complete = False
            try:
                first = next_frame(q, self.connection)
                if first.get("kind") != "head":
                    return self.send_error(502)
                status = first.get("status")
                media = first.get("media")
                if type(status) is not int or not 100 <= status <= 599 or media not in MEDIA:
                    return self.send_error(502)
                self.send_response(status)
                self.send_header("Content-Type", media)
                self.send_header("Connection", "close")
                self.end_headers()
                while True:
                    item = next_frame(q, self.connection)
                    if item.get("kind") == "end":
                        complete = True
                        break
                    if item.get("kind") != "data" or status != 200:
                        break
                    self.wfile.write(decode_bytes(item.get("body"), CHUNK))
                    self.wfile.flush()
            except (OSError, ValueError):
                pass
            finally:
                with lock:
                    pending.pop(rid, None)
                if not complete:
                    with suppress(OSError, ValueError):
                        send(sys.stdout.buffer, writer, {"kind":"cancel","id":rid})

    with Server(("127.0.0.1", GUEST_PORT), Handler) as server:
        threading.Thread(target=from_host,daemon=True).start()
        print("READY",flush=True)
        server.serve_forever(poll_interval=.15)


if __name__ == "__main__":
    if sys.argv[1:] != ["--guest"]:
        raise SystemExit(2)
    try:
        guest()
    except OSError:
        raise SystemExit(1) from None
