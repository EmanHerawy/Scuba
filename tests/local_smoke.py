"""Read-only integration checks using a disposable synthetic Docker Unix socket."""
import contextlib
import http.server
import json
import os
import re
import signal
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

FIRST = "abc0" + "a" * 60
SECOND = "abc1" + "b" * 60
REPLACEMENT = "c" * 64
NAME = "<synthetic-tag>" + "long" * 35


def is_agent_probe(command):
    return command[:2] == ["/bin/sh", "-c"] and len(command) == 3 and "command -v" in command[2]


def exec_output(handler, data):
    handler.send_response(101, "Switching Protocols")
    handler.send_header("Connection", "Upgrade")
    handler.send_header("Upgrade", "tcp")
    handler.end_headers()
    if data:
        handler.wfile.write(b"\x01\0\0\0" + len(data).to_bytes(4, "big") + data)
    handler.wfile.flush()
    handler.close_connection = True


class Engine(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    rows = []
    started = "2026-01-01T01:00:00Z"
    denied = False
    stall = threading.Event()
    cancelled = threading.Event()
    waiting = False


class DockerHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        if self.server.denied:
            self.reply(403, {"message": "synthetic permission refusal"})
        elif path.endswith("/version"):
            self.reply(200, {"ApiVersion": "1.48"})
        elif path.endswith("/info"):
            self.reply(200, {"ID": "fixture-engine"})
        elif path.endswith("/containers/json") and "all=true" in self.path:
            waiting = self.server.waiting
            if waiting:
                self.server.stall.wait(timeout=10)
            if not self.reply(200, self.server.rows) and waiting:
                self.server.cancelled.set()
        elif "/exec/" in path and path.endswith("/json"):
            self.reply(200, {"Running": False, "ExitCode": 0})
        elif path.endswith("/json") and "/containers/" in path:
            container_id = path.split("/")[-2]
            if not any(row["Id"] == container_id for row in self.server.rows):
                self.reply(404, {"message": "removed"})
                return
            snapshot = self.server.started
            state = next(row["State"] for row in self.server.rows if row["Id"] == container_id)
            config = {"Env": ["SYNTHETIC_SECRET=hidden"]}
            if state == "running":
                config["Entrypoint"] = ["codex"]
            self.reply(200, {"Id": container_id, "State": {"StartedAt": snapshot, "Status": state,
                             "Running": state == "running"}, "Config": config})
        else:
            self.reply(400, {"message": "unexpected fixture request"})

    def do_POST(self):
        path = self.path.split("?")[0]
        if "/containers/" in path and path.endswith("/exec"):
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if is_agent_probe(json.loads(body)["Cmd"]):
                self.reply(201, {"Id": "agent-" + path.split("/")[-2]})
                return
        elif "/exec/" in path and path.endswith("/start"):
            exec_output(self, b"codex\n")
            return
        self.reply(404, {"message": "unexpected fixture request"})

    def reply(self, status, value):
        body = json.dumps(value).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            return False
        return True

    def log_message(self, *_):
        pass


def row(container_id, name, state):
    return {"Id": container_id, "Names": ["/" + name], "Image": "fixture:local",
            "State": state, "Command": "hidden", "Labels": {"secret": "hidden"},
            "Mounts": []}


@contextlib.contextmanager
def scuba(endpoint):
    env = dict(os.environ, SCUBA_PORT="0", DOCKER_HOST=endpoint)
    env.pop("DOCKER_CONTEXT", None)
    with subprocess.Popen(["./target/debug/scuba"], env=env, text=True,
                          stdout=subprocess.PIPE) as process:
        base = re.search(r"http://\S+", process.stdout.readline())[0]
        try:
            with urllib.request.urlopen(base, timeout=10) as response:
                page = response.read().decode()
            token = re.search(r'name="scuba-session" content="([a-f0-9]{64})"', page)[1]

            def request(path, status=200, *, headers=None, authorized=True, method="GET"):
                request_headers = {"x-scuba-session": token} if authorized else {}
                request_headers.update(headers or {})
                req = urllib.request.Request(base + path, headers=request_headers, method=method)
                try:
                    response = urllib.request.urlopen(req, timeout=10)
                except urllib.error.HTTPError as error:
                    response = error
                with response:
                    assert response.status == status, (path, response.status, status)
                    return json.load(response) if response.headers.get_content_type() == "application/json" else None

            yield base, request
        finally:
            process.send_signal(signal.SIGINT)
            assert process.wait(timeout=10) == 0
            try:
                urllib.request.urlopen(base, timeout=2)
            except urllib.error.URLError:
                pass
            else:
                raise AssertionError("Scuba listener remained open")



def browser(base, scenario=None):
    if "--browser" in sys.argv:
        args = ["node", "tests/browser_smoke.mjs", base]
        subprocess.run(args + ([scenario] if scenario else []), check=True, timeout=60)

def main():
    with tempfile.TemporaryDirectory(prefix="scuba-", dir="/tmp") as directory:
        socket = directory + "/engine.sock"
        with Engine(socket, DockerHandler) as engine:
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with scuba("unix://" + socket) as (base, request):
                    assert request("/api/inventory")["containers"] == []
                    browser(base, "empty")
                    engine.denied = True
                    assert request("/api/inventory", 403) == "denied"
                    browser(base, "denied")
                    engine.denied = False
                    engine.rows = [row(FIRST, NAME, "exited"), row(SECOND, "fixture-running", "running")]
                    data = request("/api/inventory")["containers"]
                    assert data[0] == {"id": FIRST, "name": NAME, "image": "fixture:local", "state": "exited"}
                    assert set(data[1]) == {"id", "name", "image", "state"}
                    browser(base)
                    path = "/api/runtime/" + FIRST
                    assert request(path) == {"started_at": engine.started}
                    engine.started = "2026-01-01T02:00:00Z"
                    assert request(path) == {"started_at": engine.started}
                    engine.rows = [row(REPLACEMENT, NAME, "running")]
                    assert request("/api/inventory")["containers"][0]["id"] == REPLACEMENT
                    assert request(path, 404) == "removed"
                    request("/api/inventory", 403, authorized=False)
                    request("/api/observe/" + FIRST, 403, authorized=False)
                    request("/api/observe/" + FIRST, 403, headers={"Origin": "https://foreign.invalid"})
                    request("/api/observe/" + FIRST, 405, method="POST")
                    request("/api/inventory", 403, headers={"Origin": "https://foreign.invalid"})
                    request("/api/inventory", 403, headers={"Host": "foreign.invalid"})
                    request("/api/inventory", 405, method="POST")
                    request("/api/containers/start", 404, method="POST")
                    request("/api/runtime/abc", 404)
                    engine.waiting = True
                    started = time.monotonic()
                    try:
                        assert request("/api/inventory", 503) == "unavailable"
                        assert time.monotonic() - started < 9
                    finally:
                        engine.waiting = False
                        engine.stall.set()
                    assert engine.cancelled.wait(timeout=2), "timed-out Docker connection stayed open"
                    engine.shutdown()
                    engine.server_close()
                    assert request("/api/inventory", 503) == "unavailable"
            finally:
                engine.shutdown()
                worker.join()
        with scuba("unix://" + socket) as (base, request):
            assert request("/api/inventory", 503) == "unavailable"
            browser(base, "unavailable")
        with scuba("tcp://127.0.0.1:1") as (base, request):
            assert request("/api/inventory", 400) == "unsupported"
            browser(base, "unsupported")
    print("Synthetic inventory, endpoint, runtime, authorization and shutdown checks passed")


if __name__ == "__main__":
    main()
