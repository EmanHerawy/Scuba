"""Exercise scoped, on-demand memory reads using a synthetic Docker engine."""
import io
import itertools
import json
import re
import tarfile
import tempfile
import threading
import urllib.parse

from local_smoke import DockerHandler, Engine, FIRST, is_agent_probe, row, scuba

UUID = "00000000-0000-0000-0000-000000000001"
SESSION = "/home/agent/.codex/sessions/rollout-" + UUID + ".jsonl"
PROJECT = "/workspace/scuba"
FILE = PROJECT + "/AGENTS.md"
GLOBAL = "/home/agent/.codex/AGENTS.md"
REV = "a" * 40
BLOB = "b" * 40
FILES = {
    "/etc/passwd": "agent:x:1000:1000::/home/agent:/bin/sh\n",
    SESSION: json.dumps({"type": "session_meta", "payload": {"id": UUID, "cwd": PROJECT, "cli_version": "test"}}) + "\n",
    FILE: "Run tests\napi_key=synthetic-secret\n-----BEGIN RSA PRIVATE KEY-----\nsecret-body\n-----END RSA PRIVATE KEY-----\n",
    GLOBAL: "Use tests\n",
}
DIRS = {"/workspace", PROJECT, "/home", "/home/agent", "/home/agent/.codex",
        "/home/agent/.codex/sessions"}


class MemoryEngine(Engine):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.archives = []
        self.commands = []
        self.execs = {}
        self.ids = itertools.count()
        self.numeric_alias = False


class Handler(DockerHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        if path.endswith("/containers/" + FIRST + "/json"):
            self.reply(200, {"Id": FIRST, "State": {"Running": True, "StartedAt": self.server.started},
                             "Config": {"User": "1000" if self.server.numeric_alias else "agent", "Entrypoint": ["codex"]}})
        elif path.endswith("/containers/" + FIRST + "/top"):
            user = "1000" if self.server.numeric_alias else "agent"
            self.reply(200, {"Titles": ["PID", "USER", "COMMAND"], "Processes": [["1", user, "codex"]]})
        elif re.search(r"/exec/[^/]+/json$", path):
            cmd, status = self.server.execs[path.split("/")[-2]]
            self.reply(200, {"Running": False, "ExitCode": status})
        elif path.endswith("/containers/" + FIRST + "/archive"):
            selected = urllib.parse.parse_qs(parsed.query)["path"][0]
            self.server.archives.append(selected)
            if selected not in FILES:
                self.reply(404, {"message": "missing"})
                return
            value = FILES[selected]
            if self.server.numeric_alias and selected == "/etc/passwd":
                value = value.replace("agent:x:1000:", "node:x:1000:")
            data = value.encode()
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w") as archive:
                info = tarfile.TarInfo(selected.rsplit("/", 1)[-1])
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
            body = buffer.getvalue()
            self.send_response(200)
            self.send_header("Content-Type", "application/x-tar")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            super().do_GET()

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if path.endswith("/containers/" + FIRST + "/exec"):
            cmd = json.loads(body)["Cmd"]
            self.server.commands.append(cmd)
            status = 0
            if is_agent_probe(cmd):
                data = b"codex\n"
            elif cmd[0] == "/usr/bin/realpath":
                target = cmd[-1]
                data = (target + "\n").encode() if target in FILES or target in DIRS else b""
                status = 0 if data else 1
            elif cmd[0] == "/usr/bin/find":
                root = cmd[1]
                if root == "/home/agent/.codex/sessions":
                    data = f"1767229201.0\t{len(FILES[SESSION])}\t{SESSION}\n".encode()
                else:
                    matches = [p for p in FILES if p.rsplit("/", 1)[0] == root and p.endswith(".md")]
                    data = "".join(f"1767229201.0\t{p}\n" for p in matches).encode()
            elif cmd[0] == "/usr/bin/git":
                if "rev-parse" in cmd:
                    data = (PROJECT + "\n").encode()
                elif "log" in cmd:
                    data = (REV + "\t1767229201\n").encode()
                    if self.server.numeric_alias:
                        data, status = b"", 1
                elif "ls-tree" in cmd:
                    data = ("100644 blob " + BLOB + "\tAGENTS.md\0").encode()
                elif "cat-file" in cmd:
                    data = b"Run old tests\npassword=old-secret\n"
                else:
                    raise AssertionError(cmd)
            else:
                raise AssertionError(cmd)
            key = str(next(self.server.ids))
            self.server.execs[key] = (data, status)
            self.reply(201, {"Id": key})
        elif re.search(r"/exec/[^/]+/start$", path):
            data, _ = self.server.execs[path.split("/")[-2]]
            self.send_response(101, "Switching Protocols")
            self.send_header("Connection", "Upgrade")
            self.send_header("Upgrade", "tcp")
            self.end_headers()
            if data:
                self.wfile.write(b"\x01\0\0\0" + len(data).to_bytes(4, "big") + data)
            self.wfile.flush()
            self.close_connection = True
        else:
            self.reply(404, {"message": "unexpected endpoint"})


def main():
    with tempfile.TemporaryDirectory(prefix="scuba-memory-", dir="/tmp") as directory:
        socket = directory + "/engine.sock"
        with MemoryEngine(socket, Handler) as engine:
            engine.rows = [row(FIRST, "fixture", "running")]
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with scuba("unix://" + socket) as (_, request):
                    base = "/api/passport/" + FIRST
                    passport = request(base + "/auto?agent=codex&profile=agent&engine=fixture-engine&settings=false")
                    selection = passport["session_key"]
                    assert selection
                    params = {"agent": "codex", "profile": "agent", "engine": "fixture-engine", "selection": selection}
                    def memory(action, status=200, **extra):
                        return request(base + "/memory?" + urllib.parse.urlencode({**params, "action": action, **extra}), status)
                    engine.archives.clear()
                    catalog = memory("list")
                    assert {f["path"] for f in catalog["files"]} == {FILE, GLOBAL}
                    assert FILE not in engine.archives and GLOBAL not in engine.archives, "list read file contents"
                    file_key = next(f["key"] for f in catalog["files"] if f["path"] == FILE)
                    history = memory("history", key=file_key)
                    assert history["history_available"] and history["commits"][0]["revision"] == REV
                    assert FILE not in engine.archives, "history read current file contents"
                    current = memory("content", key=file_key, revision="current")["content"]
                    assert "Run tests" in current and "synthetic-secret" not in current and "secret-body" not in current
                    old = memory("content", key=file_key, revision=REV)["content"]
                    assert "Run old tests" in old and "old-secret" not in old
                    assert memory("content", 400, key=file_key, revision="HEAD:path") == "unsupported"
                    assert memory("content", 404, key="not-a-key", revision="current") == "removed"
                    assert memory("list", 409, engine="different-engine") == "engine_changed"
                    assert memory("list", 400, selection="../bad") == "unsupported"
                    assert memory("list", 400, profile="other") == "unsupported"
                    # The process UID is the profile key even when passwd resolves
                    # it to a different account name. History can fail independently.
                    engine.numeric_alias = True
                    alias = request(base + "/auto?agent=codex&profile=1000&engine=fixture-engine&settings=false")
                    assert alias["profile_options"] == ["1000"] and alias["profile"]["user"] == "node"
                    assert alias["profile"]["verified"] and alias["session_key"]
                    params.update(profile="1000", selection=alias["session_key"])
                    assert memory("list", 400, profile="node") == "unsupported"
                    catalog = memory("list")
                    key = next(f["key"] for f in catalog["files"] if f["path"] == FILE)
                    assert "Run tests" in memory("content", key=key, revision="current")["content"]
                    assert memory("history", key=key)["history_available"] is False
            finally:
                engine.shutdown()
                worker.join()
    print("Scoped memory metadata, explicit reads, Git revisions and redaction passed")


if __name__ == "__main__":
    main()
