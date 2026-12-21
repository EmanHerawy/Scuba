"""Exercise selected profile settings and catalog against a synthetic Docker engine."""
import io
import json
import re
import tarfile
import tempfile
import threading
import urllib.parse
import urllib.request
import urllib.error
import uuid

from local_smoke import DockerHandler, Engine, FIRST, exec_output, is_agent_probe, row, scuba

UUID = "00000000-0000-0000-0000-000000000001"
CLAUDE = "/home/agent/.claude/projects/work/" + UUID + ".jsonl"
CODEX = "/home/other/.codex/sessions/rollout-" + UUID + ".jsonl"
FILES = {
    "/etc/passwd": "agent:x:1000:1000::/home/agent:/bin/sh\nother:x:1001:1001::/home/other:/bin/sh\n",
    "/home/agent/.claude/settings.json": json.dumps({
        "permissions": {"defaultMode": "default", "allow": ["Bash(git status)", "Read(~/Documents/**)",
                         "Bash(echo secret-canary)"], "ask": ["Edit(*)"], "deny": ["Write(*)"]},
        "sandbox": {"enabled": True}, "enabledPlugins": {"sample@market": True},
        "hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": "secret-canary"}]}]},
    }),
    "/home/agent/.claude.json": json.dumps({"mcpServers": {"docs": {"command": "secret-canary", "env": {"TOKEN": "secret-canary"}}},
                                             "projects": {"work": {"mcpServers": {"private": {}}}}}),
    "/home/agent/.claude/plugins/installed_plugins.json": '{"plugins":{"sample@market":[{}]}}',
    "/home/agent/.claude/skills/example/SKILL.md": "---\nname: example\ndescription: Example skill\n---\nsecret-canary",
    "/home/agent/.claude/CLAUDE.md": "secret-canary",
    "/home/other/.codex/config.toml": 'profile = "work"\napproval_policy = "never"\nsandbox_mode = "workspace-write"\n[mcp_servers.docs]\ncommand = "secret-canary"\n[plugins."sample@market"]\nenabled = true\n[[hooks.SessionStart]]\nmatcher = "startup"\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "secret-canary"\n',
    "/home/other/.codex/skills/.system/example/SKILL.md": "---\nname: example-system\ndescription: System example\n---\nsecret-canary",
    "/home/other/.agents/skills/personal/SKILL.md": "---\nname: personal-example\ndescription: Personal example\n---\nsecret-canary",
    "/home/other/.codex/hooks.json": json.dumps({"hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": "secret-canary"}]}]}}),
    "/home/other/.codex/work.config.toml": 'approval_policy = "on-request"\n',
    "/home/other/.codex/rules/default.rules": 'prefix_rule(pattern=["git","status"], decision="allow")\nprefix_rule(pattern=["git","push","secret-canary"], decision="prompt")',
    "/home/other/.codex/AGENTS.md": "secret-canary",
    CLAUDE: json.dumps({"type": "custom-title", "customTitle": "Fix auth", "cwd": "/workspace", "sessionId": UUID}) + "\n",
    CODEX: json.dumps({"type": "session_meta", "payload": {"id": UUID, "cwd": "/other", "title": "Review API", "cli_version": "test"}}) + "\n",
}


ALIAS_SESSION = "/home/agent/.codex/sessions/rollout-" + UUID + ".jsonl"
FILES[ALIAS_SESSION] = FILES[CODEX]
FILES["/home/agent/.codex/config.toml"] = 'approval_policy = "on-request"\n'
CAPTURE = "/home/other/.codex/scuba-approvals/" + UUID + ".jsonl"
CAPTURE_RECORD = {"captureId": UUID, "threadId": UUID, "method": "item/commandExecution/requestApproval",
                  "requestedAt": 1800000000000, "respondedAt": 1800000000123, "itemId": "cmd_1", "decision": "accept", "waitMs": 123,
                  "privatePrompt": "secret-canary"}
FILES[CAPTURE] = json.dumps(CAPTURE_RECORD) + "\n" + json.dumps({**CAPTURE_RECORD, "threadId": "bad"}) + "\n"

class ProfileEngine(Engine):
    alias_home = False
    numeric_unmapped = False
    wrong_owner = False
    archives = []
    execs = {}
    bad_rules = False
    large_capture = False
    tail_reads = 0


class Handler(DockerHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.endswith("/containers/" + FIRST + "/json") and self.server.numeric_unmapped:
            self.reply(200, {"Id": FIRST, "State": {"Running": True, "StartedAt": self.server.started},
                             "Config": {"Image": "example", "User": "501:20",
                                        "Env": ["HOME=/home/agent", "CODEX_HOME=/home/agent/.codex"]}})
        elif path.endswith("/containers/" + FIRST + "/top") and self.server.numeric_unmapped:
            self.reply(200, {"Titles": ["PID", "USER", "COMMAND"], "Processes": [["1", "501", "codex"]]})
        elif path.endswith("/containers/" + FIRST + "/json") and self.server.alias_home:
            self.reply(200, {"Id": FIRST, "State": {"Running": True, "StartedAt": self.server.started},
                             "Config": {"Image": "example", "User": "1000:1000", "Entrypoint": ["codex"],
                                        "Env": ["HOME=/home/agent", "CODEX_HOME=/home/agent/.codex"]}})
        elif path.endswith("/containers/" + FIRST + "/top") and self.server.alias_home:
            self.reply(200, {"Titles": ["PID", "USER", "COMMAND"], "Processes": [["1", "1000", "codex"]]})
        elif path.endswith("/containers/" + FIRST + "/json"):
            self.reply(200, {"Id": FIRST, "State": {"Running": True, "StartedAt": self.server.started},
                             "Config": {"Image": "example", "User": "agent", "Entrypoint": ["claude"]}})
        elif path.endswith("/containers/" + FIRST + "/top"):
            self.reply(200, {"Titles": ["PID", "USER", "COMMAND"], "Processes": [["1", "agent", "claude"], ["2", "1001", "codex"], ["3", "1002", "codex"]]})
        elif re.search(r"/exec/[^/]+/json$", path):
            self.reply(200, {"ID": path.split("/")[-2], "Running": False, "ExitCode": 0})
        elif path.endswith("/containers/" + FIRST + "/archive"):
            selected = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)["path"][0]
            self.server.archives.append(selected)
            if selected not in FILES:
                self.reply(404, {"message": "missing"})
                return
            value = FILES[selected]
            if selected == CAPTURE and self.server.large_capture:
                value = "".join(json.dumps({**CAPTURE_RECORD, "captureId": str(uuid.UUID(int=i + 1)),
                                          "padding": "x" * 240}) + "\n" for i in range(800))
            if selected == "/etc/passwd" and self.server.alias_home:
                value = value.replace("agent:x:1000:1000::/home/agent", "node:x:1000:1000::/home/node")
            if self.server.bad_rules and selected.endswith(".rules"):
                value = "load('unsupported')"
            data = value.encode()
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
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The bounded reader closes oversized archives after the prefix.
        else:
            super().do_GET()

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if path.endswith("/containers/" + FIRST + "/exec"):
            cmd = json.loads(body)["Cmd"]
            assert is_agent_probe(cmd) or cmd[0] in ("/usr/bin/find", "/usr/bin/stat", "/usr/bin/tail")
            key = str(len(self.server.execs))
            self.server.execs[key] = cmd
            self.reply(201, {"Id": key})
        elif re.search(r"/exec/[^/]+/start$", path):
            cmd = self.server.execs[path.split("/")[-2]]
            if is_agent_probe(cmd):
                exec_output(self, b"codex\n" if self.server.alias_home else b"codex\nclaude\n")
                return
            if cmd[0] == "/usr/bin/tail":
                assert cmd[1:] == ["-c", str(192 * 1024), CAPTURE]
                self.server.tail_reads += 1
                data = "".join(json.dumps({**CAPTURE_RECORD, "captureId": str(uuid.UUID(int=i + 1)),
                                          "padding": "x" * 240}) + "\n" for i in range(800)).encode()[-192 * 1024:]
                self.send_response(101, "Switching Protocols")
                self.send_header("Connection", "Upgrade")
                self.send_header("Upgrade", "tcp")
                self.end_headers()
                self.wfile.write(b"\x01\x00\x00\x00" + len(data).to_bytes(4, "big") + data)
                self.wfile.flush()
                self.close_connection = True
                return
            if cmd[0] == "/usr/bin/stat":
                assert cmd[1:4] == ["-c", "%u %F", "--"] and cmd[4] in ("/home/agent", "/home/agent/.codex")
                data = (b"2000 directory\n" if self.server.wrong_owner else
                        b"501 directory\n" if self.server.numeric_unmapped else b"1000 directory\n")
                self.send_response(101, "Switching Protocols")
                self.send_header("Connection", "Upgrade")
                self.send_header("Upgrade", "tcp")
                self.end_headers()
                self.wfile.write(b"\x01\x00\x00\x00" + len(data).to_bytes(4, "big") + data)
                self.wfile.flush()
                self.close_connection = True
                return
            root = cmd[1]
            pattern = cmd[cmd.index("-name") + 1]
            matches = [p for p in FILES if p.startswith(root + "/") and
                       (p.endswith(".rules") if pattern == "*.rules" else
                        p.endswith(".jsonl") if pattern in ("*.jsonl", "rollout-*.jsonl") else
                        p.rsplit("/", 1)[-1] == pattern)]
            if "-printf" in cmd and "%T@" in cmd[-1]:
                data = "".join(f"1767229201.0\t{len(FILES[p])}\t{p}\n" for p in matches).encode()
            else:
                data = "".join(f"{len(FILES[p])}\t{p}\n" for p in matches).encode()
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
    with tempfile.TemporaryDirectory(prefix="scuba-profiles-", dir="/tmp") as directory:
        socket = directory + "/engine.sock"
        with ProfileEngine(socket, Handler) as engine:
            engine.rows = [row(FIRST, "fixture", "running")]
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with scuba("unix://" + socket) as (_, request):
                    inventory = request("/api/inventory")["containers"][0]
                    assert "discovery" not in inventory and engine.archives == [], "inventory read private files"
                    discovery = request("/api/tanks/" + FIRST + "/discovery?engine=fixture-engine")
                    assert discovery["targets"] == [{"agent": "codex", "evidence": "Executable found"},
                                                    {"agent": "claude", "evidence": "Executable found"}]
                    checked = request("/api/tanks/" + FIRST + "/check?engine=fixture-engine")
                    assert len(checked["targets"]) == 2 and engine.archives == []
                    base = "/api/passport/" + FIRST + "/auto?"
                    def profile(agent, user):
                        return request(base + urllib.parse.urlencode({"agent": agent, "profile": user, "engine": "fixture-engine", "catalog": "true"}))
                    ambiguous = request(base + "agent=codex&catalog=true")
                    assert ambiguous["session_status"] == "selection_required"
                    assert ambiguous["profile_options"] == ["1001", "1002"]
                    assert engine.archives == []
                    claude = profile("claude", "agent")
                    assert claude["profile"]["verified"] and claude["profile"]["user"] == "agent"
                    settings = {s["key"]: s for s in claude["settings"]}
                    assert len(settings["allow"]["items"]) == 3
                    assert settings["allow"]["items"][2]["name"] == "Bash([arguments hidden])"
                    assert [i["name"] for i in settings["mcp"]["items"]] == ["docs"]
                    assert settings["plugins"]["items"][0]["state"].endswith("Installation recorded")
                    assert settings["skills"]["items"][0]["description"] == "Example skill"
                    assert claude["session_files"][0]["title"] == "Fix auth"
                    assert claude["session_files"][0]["workspace"] == "/workspace"
                    assert claude["session_text"] is None
                    assert "secret-canary" not in json.dumps(claude)
                    assert not any(p.startswith("/home/other/") for p in engine.archives)
                    codex = profile("codex", "1001")
                    settings = {s["key"]: s for s in codex["settings"]}
                    assert settings["approval"]["value"] == "on-request"
                    assert settings["sandbox"]["value"] == "workspace-write"
                    assert [i["state"] for i in settings["rules"]["items"]] == ["allow", "prompt"]
                    assert [(i["name"], i["kind"]) for i in settings["skills"]["items"]] == [
                        ("example-system", "System skill"), ("personal-example", "Skill")]
                    assert [(i["name"], i["state"]) for i in settings["plugins"]["items"]] == [
                        ("sample@market", "Enabled in settings")]
                    assert [i["name"] for i in settings["hooks"]["items"]] == ["PreToolUse", "Inline hooks"]
                    assert settings["hooks"]["items"][1]["source"] == "/home/other/.codex/config.toml"
                    assert "allow" not in settings and "deny" not in settings
                    assert codex["session_files"][0]["workspace"] == "/other"
                    assert "secret-canary" not in json.dumps(codex)
                    assert CAPTURE not in engine.archives, "catalog must not read approval captures"
                    selected = request(base + "agent=codex&profile=1001&engine=fixture-engine&settings=false")
                    assert len(selected["approval_records"]) == 1
                    assert selected["approval_records"][0]["waitMs"] == 123
                    assert selected["approval_capture_status"] == "partial", "invalid records must be reported"
                    original_capture = FILES[CAPTURE]
                    FILES[CAPTURE] = json.dumps(CAPTURE_RECORD) + "\n"
                    clean = request(base + "agent=codex&profile=1001&engine=fixture-engine&settings=false")
                    assert clean["approval_capture_status"] == "complete"
                    saved = FILES.pop(CAPTURE)
                    missing = request(base + "agent=codex&profile=1001&engine=fixture-engine&settings=false")
                    assert missing["approval_capture_status"] == "not_recorded"
                    FILES[CAPTURE] = saved
                    FILES[CAPTURE] = original_capture
                    assert "secret-canary" not in json.dumps(selected["approval_records"])
                    assert CAPTURE in engine.archives
                    engine.large_capture = True
                    large = request(base + "agent=codex&profile=1001&engine=fixture-engine&settings=false")
                    assert large["approval_capture_status"] == "partial"
                    ids = {r["captureId"] for r in large["approval_records"]}
                    assert str(uuid.UUID(int=1)) in ids and str(uuid.UUID(int=800)) in ids
                    assert engine.tail_reads == 1
                    engine.large_capture = False
                    engine.bad_rules = True
                    codex = profile("codex", "1001")
                    rules = next(s for s in codex["settings"] if s["key"] == "rules")
                    assert rules["status"] == "unsupported" and not rules["items"]
                    engine.alias_home = True
                    alias = request(base + "agent=codex&catalog=true")
                    assert alias["profile"] == {"user": "node", "home": "/home/agent",
                                                "config_home": "/home/agent/.codex", "verified": True}
                    assert alias["session_count"] == 1 and alias["session_files"][0]["workspace"] == "/other"
                    engine.wrong_owner = True
                    rejected = request(base + "agent=codex&catalog=true")
                    assert not rejected["profile"]["verified"] and rejected["session_status"] == "discovery_unavailable"
                    engine.alias_home = False
                    engine.numeric_unmapped = True
                    engine.wrong_owner = False
                    numeric = request(base + "agent=codex&profile=501&catalog=true&settings=false")
                    assert numeric["profile"] == {"user": "501", "home": "/home/agent",
                                                  "config_home": "/home/agent/.codex", "verified": True}
                    assert numeric["session_count"] == 1
                    engine.wrong_owner = True
                    rejected = request(base + "agent=codex&profile=501&catalog=true&settings=false")
                    assert not rejected["profile"]["verified"] and rejected["session_status"] == "discovery_unavailable"
            finally:
                engine.shutdown()
                worker.join()
    print("Selected profile, safe settings, native rules and catalog checks passed")


if __name__ == "__main__":
    main()
