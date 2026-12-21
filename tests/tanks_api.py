"""Exercise tank discovery and scoped details with a synthetic Docker engine."""
import json
import tempfile
import threading
import urllib.parse

from local_smoke import DockerHandler, Engine, FIRST, SECOND, exec_output, is_agent_probe, row, scuba

IMAGE = "sha256:" + "a" * 64
HOST_PATH = "/private/synthetic-host-path"


class Handler(DockerHandler):
    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if "/exec/" in path and path.endswith("/json"):
            self.reply(200, {"Running": False, "ExitCode": 0})
        elif path.endswith("/images/" + IMAGE + "/json"):
            self.reply(200, {"Id": IMAGE, "Os": "linux", "Architecture": "arm64"})
        elif path.endswith("/containers/" + FIRST + "/top"):
            self.server.top_calls += 1
            self.reply(200, {"Titles": ["PID", "PPID", "STAT", "STARTED", "USER", "COMMAND"],
                             "Processes": [["1", "0", "S", "10:00", "agent", "codex"],
                                           ["2", "1", "S", "10:01", "agent", "claude"],
                                           ["3", "1", "S", "10:02", "agent", "claude"]]})
        elif path.endswith("/containers/" + FIRST + "/json"):
            self.reply(200, {"Id": FIRST, "Image": IMAGE,
                "State": {"Running": True, "Status": "running", "StartedAt": self.server.started},
                "Config": {"Image": "fishbowl-codex:fixture", "Entrypoint": ["codex"],
                           "WorkingDir": "/workspace", "User": "agent",
                           "Env": ["TOKEN=synthetic-secret", "TOKEN=other", "PATH=/bin"]},
                "HostConfig": {"NetworkMode": "bridge", "ReadonlyRootfs": True, "Privileged": False,
                               "PidsLimit": 128, "CapAdd": ["NET_ADMIN"], "CapDrop": ["ALL"],
                               "SecurityOpt": ["no-new-privileges", "seccomp=private-policy"]},
                "Mounts": [{"Type": "bind", "Source": HOST_PATH, "Destination": "/workspace", "RW": True},
                           {"Type": "volume", "Name": "profile", "Source": "/hidden/volume",
                            "Destination": "/profile", "RW": False}],
                "NetworkSettings": {"Networks": {"bridge": {"IPAddress": "172.17.0.2"}},
                    "Ports": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "3000"}], "80/tcp": None}}})
        elif path.endswith("/containers/" + SECOND + "/json"):
            self.reply(200, {"Id": SECOND, "State": {"Running": True, "Status": "running"},
                             "Config": {"Image": "fishbowl-claude:fixture", "Entrypoint": ["/bin/sh"]}})
        else:
            super().do_GET()

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.endswith(("/containers/" + FIRST + "/exec", "/containers/" + SECOND + "/exec")):
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            assert is_agent_probe(json.loads(body)["Cmd"])
            container = path.split("/")[-2]
            self.server.execs[container] = b"codex\nclaude\n" if container == FIRST else b""
            self.reply(201, {"Id": container})
        elif "/exec/" in path and path.endswith("/start"):
            exec_output(self, self.server.execs[path.split("/")[-2]])
        else:
            self.reply(404, {"message": "unexpected endpoint"})


def main():
    with tempfile.TemporaryDirectory(prefix="scuba-tanks-", dir="/tmp") as directory:
        socket = directory + "/engine.sock"
        with Engine(socket, Handler) as engine:
            engine.rows = [row(FIRST, "primary", "running"), row(SECOND, "hint", "running")]
            engine.top_calls = 0
            engine.execs = {}
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with scuba("unix://" + socket) as (_, request):
                    assert request("/api/inventory")["engine_id"] == "fixture-engine"
                    base = "/api/tanks/" + FIRST
                    confirmed = request(base + "/discovery?engine=fixture-engine")
                    assert confirmed["outcome"] == "confirmed"
                    expected = [{"agent": "codex", "evidence": "Executable found"},
                                {"agent": "claude", "evidence": "Executable found"}]
                    assert confirmed["targets"] == expected
                    hint = request("/api/tanks/" + SECOND + "/discovery?engine=fixture-engine")
                    assert hint["outcome"] == "unknown" and hint["targets"] == []
                    assert engine.top_calls == 0
                    assert request(base + "/details?engine=other", 409) == "engine_changed"
                    details = request(base + "/details?engine=fixture-engine")
                    assert details["platform"] == "linux / arm64"
                    assert details["env_names"] == ["PATH", "TOKEN"] and details["env_count"] == 2
                    assert details["binding_count"] == 1 and details["mount_count"] == 2
                    assert details["networks"][0]["ipv4"] == "172.17.0.2"
                    assert details["pids_limit"] == 128
                    serialized = json.dumps(details)
                    for secret in ["synthetic-secret", "private-policy", HOST_PATH, "/hidden/volume"]:
                        assert secret not in serialized
                    mount = details["mounts"][0]["key"]
                    assert request(base + "/mount/" + mount + "?engine=fixture-engine")["path"] == HOST_PATH
                    assert request(base + "/mount/" + mount + "?engine=other", 409) == "engine_changed"
                    checked = request(base + "/check?engine=fixture-engine")
                    assert checked["targets"] == expected
                    assert engine.top_calls == 0
                    assert request("/api/tanks/not-an-id/discovery", 404) == "removed"
                    request(base + "/details", 403, authorized=False)
            finally:
                engine.shutdown()
                worker.join()
    print("Tank discovery, engine identity, details and privacy checks passed")


if __name__ == "__main__":
    main()
