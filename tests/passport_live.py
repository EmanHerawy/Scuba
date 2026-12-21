"""Check session discovery, selection and refresh with a disposable Docker fixture."""
import io
import json
import re
import tarfile
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request

from local_smoke import DockerHandler, Engine, FIRST, exec_output, is_agent_probe, row, scuba

PATH = "/home/agent/.codex/sessions/2026/rollout-test-00000000-0000-0000-0000-000000000001.jsonl"
OTHER_PATH = "/home/agent/.codex/sessions/2026/rollout-other.jsonl"
DUPLICATE_PATH = "/home/agent/.codex/sessions/2025/rollout-copy-00000000-0000-0000-0000-000000000001.jsonl"


class LiveEngine(Engine):
    revision = 1
    archives = 0
    started = "2026-01-01T01:00:00Z"
    execs = {}
    counter = 0
    multi = False
    duplicate = False
    other_revision = 1

    def contents(self, path=PATH):
        if path == DUPLICATE_PATH:
            return b'{"type":"session_meta","payload":{"id":"duplicate"}}\n'
        if path == OTHER_PATH:
            return (json.dumps({"type": "session_meta", "payload": {"id": "other"}}) + "\n").encode()
        return (json.dumps({"type": "session_meta", "payload": {"id": "synthetic"}}) + "\n" +
                "\n".join(json.dumps({"type": "event_msg", "payload": {
                    "type": "agent_message", "message": f"Update {i}"}})
                    for i in range(self.revision)) + "\n").encode()


class Handler(DockerHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.endswith("/containers/" + FIRST + "/json"):
            self.reply(200, {"Id": FIRST, "State": {"Running": True, "Paused": False, "StartedAt": self.server.started},
                             "Config": {"Image": "fishbowl-codex:fixture", "Entrypoint": ["codex"]}})
        elif re.search(r"/exec/[^/]+/json$", path):
            self.reply(200, {"ID": path.split("/")[-2], "Running": False, "ExitCode": 0})
        elif path.endswith("/containers/" + FIRST + "/archive"):
            selected = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)["path"][0]
            allowed = [PATH] + ([OTHER_PATH] if self.server.multi else []) + ([DUPLICATE_PATH] if self.server.duplicate else [])
            assert selected in allowed
            self.server.archives += 1
            data = self.server.contents(selected)
            output = io.BytesIO()
            with tarfile.open(fileobj=output, mode="w") as archive:
                member = tarfile.TarInfo(selected.rsplit("/", 1)[-1])
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
            body = output.getvalue()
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
            assert is_agent_probe(cmd) or cmd[0] == "/usr/bin/find", cmd
            self.server.counter += 1
            exec_id = f"fixture-{self.server.counter}"
            self.server.execs[exec_id] = cmd
            self.reply(201, {"Id": exec_id})
        elif re.search(r"/exec/[^/]+/start$", path):
            assert path.split("/")[-2] in self.server.execs
            if is_agent_probe(self.server.execs[path.split("/")[-2]]):
                exec_output(self, b"codex\n")
                return
            data = f"{1767229200 + self.server.revision}.0\t{len(self.server.contents())}\t{PATH}\n".encode()
            if self.server.multi:
                data += f"{1767229100 + self.server.other_revision}.0\t{len(self.server.contents(OTHER_PATH))}\t{OTHER_PATH}\n".encode()
            if self.server.duplicate:
                data += f"1767229000.0\t{len(self.server.contents(DUPLICATE_PATH))}\t{DUPLICATE_PATH}\n".encode()
            self.send_response(101, "Switching Protocols")
            self.send_header("Connection", "Upgrade")
            self.send_header("Upgrade", "tcp")
            self.end_headers()
            self.wfile.write(b"\x01\x00\x00\x00" + len(data).to_bytes(4, "big") + data)
            self.wfile.flush()
            self.close_connection = True
        else:
            self.reply(404, {"message": "unexpected endpoint"})


def main():
    with tempfile.TemporaryDirectory(prefix="scuba-live-", dir="/tmp") as directory:
        socket = directory + "/engine.sock"
        with LiveEngine(socket, Handler) as engine:
            engine.rows = [row(FIRST, "fixture", "running")]
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with scuba("unix://" + socket) as (base, _):
                    with urllib.request.urlopen(base) as response:
                        token = re.search(rb'name="scuba-session" content="([a-f0-9]{64})"', response.read())[1].decode()

                    def request(tag=None, selection=None):
                        headers = {"x-scuba-session": token}
                        if tag:
                            headers["If-None-Match"] = tag
                        query = "?" + urllib.parse.urlencode({"selection": selection}) if selection else ""
                        req = urllib.request.Request(base + "/api/passport/" + FIRST + "/auto" + query, headers=headers)
                        try:
                            response = urllib.request.urlopen(req, timeout=10)
                        except urllib.error.HTTPError as error:
                            response = error
                        with response:
                            data = response.read()
                            return response.status, response.headers.get("ETag"), json.loads(data) if data and response.status < 400 else None

                    status, tag, data = request()
                    assert status == 200 and tag and data["session_status"] == "loaded", (status, tag, data)
                    assert engine.archives == 1
                    assert request(tag) == (304, tag, None)
                    assert engine.archives == 1, "unchanged session was downloaded"
                    engine.revision = 2
                    status, next_tag, data = request(tag)
                    assert status == 200 and next_tag != tag and "Update 1" in data["session_text"]
                    assert engine.archives == 2
                    engine.started = "2026-01-01T02:00:00Z"
                    status, restarted_tag, _ = request(next_tag)
                    assert status == 200 and restarted_tag != next_tag
                    engine.multi = True
                    status, multi_tag, data = request(restarted_tag)
                    assert status == 200 and multi_tag != restarted_tag
                    assert data["session_count"] == 2 and len(data["session_files"]) == 2
                    newest, older = data["session_files"]
                    assert data["session_key"] == newest["key"] and newest["key"] != older["key"]
                    assert PATH not in json.dumps(data["session_files"])
                    status, older_tag, older_data = request(selection=older["key"])
                    assert status == 200 and older_data["session_key"] == older["key"]
                    assert '"other"' in older_data["session_text"] and "Update" not in older_data["session_text"]
                    assert request(older_tag, older["key"]) == (304, older_tag, None)
                    engine.other_revision += 1
                    status, changed_tag, _ = request(older_tag, older["key"])
                    assert status == 200 and changed_tag != older_tag
                    engine.duplicate = True
                    status, _, data = request()
                    assert status == 200 and data["session_count"] == 2 and len(data["session_files"]) == 3
                    copy = data["session_files"][2]
                    assert copy["session_id"] == newest["session_id"] and copy["key"] != newest["key"]
                    assert request(selection=copy["key"])[2]["session_key"] == copy["key"]
                    engine.duplicate = False
                    engine.multi = False
                    status, _, data = request(selection=older["key"])
                    assert status == 200 and data["session_status"] == "selection_missing"
                    assert data["session_text"] is None and data["session_key"] is None
                    assert request(selection="../auth.json")[0] == 400
            finally:
                engine.shutdown()
                worker.join()
    print("Session discovery, isolated selection, conditional reads and restart checks passed")


if __name__ == "__main__":
    main()
