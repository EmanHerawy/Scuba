"""Synthetic Docker socket checks for the bounded log tail. No live engine needed."""
from contextlib import contextmanager
import http.client
import json
import os
from queue import Queue
import re
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request

from local_smoke import DockerHandler, Engine, FIRST

STAMP = b"2026-01-01T01:00:01Z "
CANARY = b"SYNTHETIC_VALUE_89"
ROUTE = "/api/observe/" + FIRST


def header(size, stream=1):
    return bytes([stream, 0, 0, 0]) + size.to_bytes(4, "big")


def frame(payload, stream=1):
    return header(len(payload), stream) + payload


class Handler(DockerHandler):
    def do_GET(self):
        path, _, query = self.path.partition("?")
        engine = self.server
        if path.endswith("/version"):
            self.reply(200, {"ApiVersion": "1.48"})
            return
        if path.endswith(f"/{FIRST}/json"):
            identity = "b" * 64 if engine.mode == "wrong_id" else FIRST
            self.reply(200, {"Id": identity, "State": {"Status": "running", "StartedAt": engine.started},
                             "HostConfig": {"LogConfig": {"Type": engine.driver}},
                             "Config": {"Tty": engine.tty}})
            return
        if not path.endswith(f"/{FIRST}/logs"):
            self.reply(404, {})
            return
        engine.requests.append(query)
        self.send_response(501 if engine.mode == "denied" else 200)
        if engine.mode == "chunked":
            self.send_header("Transfer-Encoding", "chunked")
        elif engine.mode != "close":
            self.send_header("Content-Length", str(engine.length))
        if engine.mode == "ambiguous":
            self.send_header("Transfer-Encoding", "chunked")
        if engine.mode == "large_header":
            self.send_header("X-Fixture", "x" * 9000)
        self.end_headers()
        sent = 0
        try:
            if engine.mode == "restart":
                engine.started = "2026-01-01T02:00:00Z"
            if engine.mode == "chunked":
                for start in range(0, len(engine.body), engine.chunk_size):
                    chunk = engine.body[start:start + engine.chunk_size]
                    self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            else:
                self.wfile.write(engine.body)
            if engine.mode == "paced":
                self.connection.settimeout(1)
                while sent < 4 * 1024 * 1024:
                    self.wfile.write(b"x" * 8192)
                    sent += 8192
                    time.sleep(0.003)
                raise AssertionError("Reader consumed the oversized frame")
            if engine.mode in {"oversized", "stall"}:
                engine.began.put(time.monotonic())
                self.connection.settimeout(6)
                closed = self.connection.recv(1) == b""
                engine.closed.put((closed, time.monotonic()))
        except (BrokenPipeError, ConnectionResetError):
            if engine.mode == "paced":
                engine.sent.put(sent)
            if engine.mode in {"oversized", "stall"}:
                engine.closed.put((True, time.monotonic()))


@contextmanager
def app(socket_path):
    env = dict(os.environ, SCUBA_PORT="0", DOCKER_HOST="unix://" + socket_path)
    env.pop("DOCKER_CONTEXT", None)
    with subprocess.Popen(["./target/debug/scuba"], env=env, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
        address = re.search(r"http://(127\.0\.0\.1):(\d+)", process.stdout.readline())
        host, port = address[1], int(address[2])
        try:
            with urllib.request.urlopen(address[0], timeout=5) as response:
                token = re.search(rb'name="scuba-session" content="([a-f0-9]{64})"',
                                  response.read())[1].decode()

            def read(path, expected=200, authorized=True):
                connection = http.client.HTTPConnection(host, port, timeout=10)
                try:
                    connection.request("GET", path, headers={"x-scuba-session": token} if authorized else {})
                    response = connection.getresponse()
                    body = response.read()
                    assert response.status == expected
                    assert CANARY not in body
                    return json.loads(body) if expected == 200 else None
                finally:
                    connection.close()

            yield read, (host, port), token, process.pid
        finally:
            process.send_signal(signal.SIGINT)
            assert process.wait(timeout=10) == 0
            assert CANARY not in process.stderr.read().encode()
            try:
                socket.create_connection((host, port), timeout=1).close()
            except ConnectionRefusedError:
                pass
            else:
                raise AssertionError("Scuba listener remained open")


def configure(engine, mode, body=b"", length=None, tty=False):
    engine.mode, engine.body, engine.tty = mode, body, tty
    engine.length = len(body) if length is None else length


def rss(pid):
    return int(subprocess.check_output(["ps", "-p", str(pid), "-o", "rss="], text=True))


def check(engine, read, address, token, pid):
    path = ROUTE + "?logs=true"
    def logs():
        return read(path)["logs"]

    configure(engine, "close")
    assert read(ROUTE)["logs"] is None
    read(path, expected=403, authorized=False)
    assert engine.requests == []
    assert logs() == {"status": "available", "data": {"records": [], "limited": False}}
    engine.driver = "none"
    prior = len(engine.requests)
    assert logs() == {"status": "unavailable"} and len(engine.requests) == prior
    engine.driver = "json-file"
    configure(engine, "denied")
    assert logs() == {"status": "unavailable"}

    # An HTTP chunk boundary may divide any Docker header or log line.
    configure(engine, "chunked", frame(STAMP + b"pass") + frame(STAMP + b"error\n", 2)
              + frame(STAMP + b"word=" + CANARY + b"\n")
              + frame(STAMP + b"password=" + CANARY + b"\n")
              + frame(STAMP + b"unfinished " + CANARY))
    records = logs()["data"]["records"]
    assert [(r["stream"], r["text"], r["truncated"]) for r in records] == [
        ("stdout", "[partial record withheld]", True), ("stderr", "error", False),
        ("stdout", "[redacted]", False), ("stdout", "[partial record withheld]", True),
    ]
    assert records[1]["source_at"] == "2026-01-01T01:00:01Z"

    configure(engine, "length", STAMP + b"hello\n" + STAMP + b"\x1b[31m" + CANARY + b"\n"
              + STAMP + b"password=\r" + CANARY + b"\n" + STAMP + b"x" * 6000 + b"\n" + STAMP + b"again\n", tty=True)
    records = logs()["data"]["records"]
    assert [row["text"] for row in records] == [
        "hello", "[control sequence withheld]", "[control sequence withheld]", "[oversized record withheld]", "again",
    ]
    assert all(row["stream"] == "merged" for row in records)
    configure(engine, "length", STAMP + b"x" * (128 * 1024) + CANARY, tty=True)
    assert logs() == {"status": "available", "data": {"limited": True, "records": [
        {"stream": "merged", "source_at": None, "text": "[oversized record withheld]", "truncated": True},
    ]}}
    configure(engine, "length", STAMP + b"guess\n", tty=None)
    assert logs()["data"]["records"][0]["stream"] == "merged"

    for body in (b"\x01\x00", header(30) + b"abc", header(1, 3) + b"x"):
        configure(engine, "length", body)
        assert logs() == {"status": "unavailable"}
    for mode in ("ambiguous", "large_header"):
        configure(engine, mode)
        assert logs() == {"status": "unavailable"}
    configure(engine, "wrong_id")
    prior = len(engine.requests)
    read(path, expected=404)
    assert len(engine.requests) == prior
    configure(engine, "chunked", b"x" * 10000, tty=True)
    assert logs() == {"status": "unavailable"}  # framing overhead reaches its own cap
    configure(engine, "length", frame(STAMP + b"row\n") * 180)
    capped = logs()["data"]
    assert len(capped["records"]) == 160 and capped["limited"]

    configure(engine, "restart", frame(STAMP + b"old interval\n"))
    assert logs() == {"status": "interrupted"}

    # Declare 4 MiB without sending its body. A streaming decoder waiting for
    # payload will time out. A framing guard will return and close immediately.
    configure(engine, "oversized", header(4 * 1024 * 1024), 4 * 1024 * 1024 + 8)
    timing = []
    marks = [rss(pid)]
    for index in range(50):
        start = time.monotonic()
        assert logs() == {"status": "available", "data": {"records": [], "limited": True}}
        engine.began.get(timeout=1)
        closed, end = engine.closed.get(timeout=1)
        assert closed and end - start < 1
        timing.append(end - start)
        if index in {9, 24, 49}:
            marks.append(rss(pid))
    print(f"50 x 4 MiB frame declarations, zero payload sent, max upstream close {max(timing)*1000:.1f} ms")
    time.sleep(1)
    marks.append(rss(pid))
    print(f"RSS KiB at baseline, 10/25/50 requests, and 1 s idle: {marks}")

    configure(engine, "paced", header(4 * 1024 * 1024), 4 * 1024 * 1024 + 8)
    sent = []
    for _ in range(3):
        assert logs() == {"status": "available", "data": {"records": [], "limited": True}}
        sent.append(engine.sent.get(timeout=1))
    assert max(sent) <= 64 * 1024
    print(f"Three paced oversized replies: bytes written before close {sent}, RSS {rss(pid)} KiB")

    configure(engine, "stall", header(128) + STAMP, 136)
    start = time.monotonic()
    assert logs() == {"status": "interrupted"}
    engine.began.get(timeout=1)
    assert engine.closed.get(timeout=1)[0]
    duration = time.monotonic() - start
    assert 3.8 <= duration < 6
    print(f"Stalled frame timed out and closed upstream after {duration:.3f} s")

    with socket.create_connection(address, timeout=2) as downstream:
        host, port = address
        downstream.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\n"
                            f"x-scuba-session: {token}\r\n\r\n").encode())
        engine.began.get(timeout=1)
        start = time.monotonic()
        downstream.shutdown(socket.SHUT_RDWR)
    closed, end = engine.closed.get(timeout=1)
    assert closed and end - start < 1
    print(f"Client abort closed upstream after {(end-start)*1000:.1f} ms")
    assert all(set(query.split("&")) == {"stdout=true", "stderr=true", "timestamps=true", "tail=80"}
               for query in engine.requests)


def main():
    with tempfile.TemporaryDirectory(prefix="scuba-log-fixture-", dir="/tmp") as directory:
        path = directory + "/engine.sock"
        with Engine(path, Handler) as engine:
            engine.driver = "json-file"
            engine.chunk_size = 1
            engine.requests = []
            engine.began = Queue()
            engine.closed = Queue()
            engine.sent = Queue()
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with app(path) as (read, address, token, pid):
                    check(engine, read, address, token, pid)
            finally:
                engine.shutdown()
                worker.join()
    print("Bounded log API fixture passed; listener and Unix socket closed")


if __name__ == "__main__":
    main()
