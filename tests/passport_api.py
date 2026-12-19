"""Exercise the scoped Docker archive reader with a synthetic engine."""
import io
import json
import re
import tarfile
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from local_smoke import DockerHandler, Engine, FIRST, row, scuba

PATH = "/home/agent/.codex/sessions/2026/rollout-test.jsonl"
DATA = b'{"type":"session_meta","payload":{"id":"synthetic"}}\n'


class Handler(DockerHandler):
    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if not parsed.path.endswith("/archive"):
            return super().do_GET()
        path = urllib.parse.parse_qs(parsed.query).get("path", [""])[0]
        assert path == PATH
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as archive:
            member = tarfile.TarInfo("rollout-test.jsonl")
            member.size = len(DATA)
            archive.addfile(member, io.BytesIO(DATA))
        body = buf.getvalue()
        self.send_response(200)
        self.send_header("Content-Type", "application/x-tar")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    with tempfile.TemporaryDirectory(prefix="scuba-passport-", dir="/tmp") as directory:
        socket = directory + "/engine.sock"
        with Engine(socket, Handler) as engine:
            engine.rows = [row(FIRST, "fixture", "running")]
            worker = threading.Thread(target=engine.serve_forever)
            worker.start()
            try:
                with scuba("unix://" + socket) as (base, _):
                    with urllib.request.urlopen(base) as response:
                        token = re.search(rb'name="scuba-session" content="([a-f0-9]{64})"', response.read())[1].decode()
                    def request(path, authorized=True):
                        url = base + "/api/passport/" + FIRST + "/session?" + urllib.parse.urlencode({"path": path})
                        headers = {"x-scuba-session": token} if authorized else {}
                        try:
                            with urllib.request.urlopen(urllib.request.Request(url, headers=headers)) as response:
                                return response.status, response.read()
                        except urllib.error.HTTPError as error:
                            return error.code, error.read()
                    assert request(PATH) == (200, DATA)
                    assert request(PATH, False)[0] == 403
                    assert request("/home/agent/.codex/auth.json")[0] == 400
                    assert request("/home/agent/.codex/sessions/../auth.jsonl")[0] == 400
            finally:
                engine.shutdown()
                worker.join()
    print("Scoped session archive and authorization checks passed")


if __name__ == "__main__":
    main()
