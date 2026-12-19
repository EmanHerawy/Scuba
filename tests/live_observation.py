"""Opt-in Docker Desktop smoke and overhead check using an existing local image."""
from datetime import datetime
import json
import os
import secrets
import statistics
import subprocess
import time
from urllib.parse import urlsplit

from local_smoke import scuba


def sample(request, container, query="logs=true&processes=true&metrics=true"):
    start = time.monotonic()
    data = request(f"/api/observe/{container}?{query}")
    return data, time.monotonic() - start


def main():
    endpoint = os.environ.get("DOCKER_HOST") if not os.environ.get("DOCKER_CONTEXT") else None
    if not endpoint:
        endpoint = subprocess.check_output(
            ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], text=True
        ).strip()
    if not endpoint.startswith("unix:///"):
        raise SystemExit("A local Unix Docker endpoint is required.")
    environment = {key: value for key, value in os.environ.items() if key not in {"DOCKER_CONTEXT", "DOCKER_HOST"}}

    def docker(*arguments):
        return subprocess.check_output(["docker", "--host", endpoint, *arguments], text=True, env=environment).strip()

    docker("image", "inspect", "--format", "{{.Id}}", "busybox:1.37")
    prefix = "scuba-observation-" + secrets.token_hex(5)
    owned = []

    def start(suffix, command, driver="json-file", tty=False):
        options = ["-t"] if tty else []
        container = docker("run", "--pull=never", "--network=none", "--name", prefix + suffix,
                           "--log-driver", driver, "--memory", "32m", "--cpus", "0.5",
                           "-d", *options, "busybox:1.37", "sh", "-c", command)
        owned.append(container)
        return container

    try:
        first = start("-primary", "echo hello; echo stderr-demo >&2; echo password=SYNTHETIC_SECRET; "
                      "sleep 50 & wait")
        tty = start("-tty", "echo merged-demo; sleep 50", tty=True)
        quiet = start("-none", "sleep 50", driver="none")
        with scuba(endpoint) as (base, request):
            port = urlsplit(base).port
            pid = subprocess.check_output(["lsof", "-ti", f"TCP:{port}", "-sTCP:LISTEN"], text=True).strip()

            def usage():
                cpu, rss = subprocess.check_output(["ps", "-p", pid, "-o", "%cpu=,rss="], text=True).split()
                return float(cpu), int(rss)

            idle = []
            for _ in range(3):
                idle.append(usage())
                time.sleep(0.5)

            data, first_seconds = sample(request, first)
            assert data["overview"]["network_mode"] == "none", data
            assert data["overview"]["memory_limit"] == 32 * 1024 * 1024
            assert data["overview"]["cpu_limit"] == 0.5
            assert data["logs"]["status"] == "available", data["logs"]
            rows = data["logs"]["data"]["records"]
            assert any(row["text"] == "hello" and row["stream"] == "stdout" for row in rows), rows
            assert any(row["text"] == "stderr-demo" and row["stream"] == "stderr" for row in rows)
            assert "SYNTHETIC_SECRET" not in json.dumps(data)
            assert data["processes"]["status"] == "available", data["processes"]
            ps = data["processes"]["data"]
            assert any(row["parent"] in {parent["pid"] for parent in ps} for row in ps)
            assert data["metrics"]["status"] == "available", data["metrics"]
            assert data["metrics"]["data"]["memory"] is not None

            def latency(record):
                timestamp = datetime.fromisoformat(record["source_at"]).timestamp()
                return max(0.0, data["observed_ms"] / 1000 - timestamp)

            log_lag = [latency(row) for row in rows if row["source_at"]]
            samples, active, observed = [first_seconds], [], [data["observed_ms"]]
            for _ in range(5):
                time.sleep(1)
                reading, duration = sample(request, first)
                samples.append(duration)
                observed.append(reading["observed_ms"])
                active.append(usage())
            merged, _ = sample(request, tty, "logs=true")
            assert any(row["text"] == "merged-demo" and row["stream"] == "merged"
                       for row in merged["logs"]["data"]["records"]), merged["logs"]
            unsupported, _ = sample(request, quiet, "logs=true")
            assert unsupported["logs"]["status"] == "unavailable"
            assert "hello" not in json.dumps(merged) and "merged-demo" not in json.dumps(data)
            initial_runtime = data["overview"]["started_at"]
            docker("restart", "--time", "0", first)
            restarted, _ = sample(request, first, "")
            assert restarted["overview"]["started_at"] != initial_runtime
            docker("stop", "--time", "0", first)
            stopped, _ = sample(request, first, "processes=true&metrics=true")
            assert stopped["overview"]["state"] == "exited"
            assert stopped["processes"]["status"] == "unavailable"
            docker("rm", first)
            owned.remove(first)
            assert request(f"/api/observe/{first}", 404) == "removed"
            beginning = time.monotonic()
            burst = start("-primary", "i=0; while [ $i -lt 1200 ]; do echo observation-burst-$i; i=$((i+1)); done; "
                          "sleep 2; echo observation-late-marker; sleep 1; "
                          "while [ $i -lt 2400 ]; do j=0; "
                          "while [ $j -lt 30 ]; do echo observation-sustained-$i; j=$((j+1)); i=$((i+1)); done; "
                          "sleep 0.2; done; sleep 40")
            burst_data, burst_seconds = sample(request, burst, "logs=true")
            assert not any(row["text"] == "observation-late-marker" for row in burst_data["logs"]["data"]["records"])
            withheld = time.monotonic()
            found = None
            repeated_rss = []
            sustained = set()
            for _ in range(24):
                time.sleep(0.35)
                repeated, _ = sample(request, burst, "logs=true")
                repeated_rss.append(usage()[1])
                assert len(repeated["logs"]["data"]["records"]) <= 160
                sustained.update(row["text"] for row in repeated["logs"]["data"]["records"]
                                 if row["text"].startswith("observation-sustained-"))
                if found is None:
                    if any(row["text"] == "observation-late-marker" for row in repeated["logs"]["data"]["records"]):
                        found = time.monotonic()
                    else:
                        withheld = time.monotonic()
            assert found is not None and len(sustained) > 300
            assert burst_data["logs"]["data"]["limited"]
            assert len(burst_data["logs"]["data"]["records"]) <= 160
            assert request(f"/api/observe/{first}", 404) == "removed"
            after = []
            for _ in range(3):
                after.append(usage())
                time.sleep(0.5)
            print(json.dumps({
                "active_samples": len(samples), "active_window_s": (observed[-1] - observed[0]) / 1000,
                "first_activity_response_s": first_seconds, "host_receipt_minus_docker_log_timestamp_s": log_lag,
                "response_median_s": statistics.median(samples),
                "mean_process_and_metrics_sample_interval_s": (observed[-1] - observed[0]) / 1000 / (len(observed) - 1),
                "idle_cpu_percent_rss_kib": idle, "active_cpu_percent_rss_kib": active,
                "after_cpu_percent_rss_kib": after, "burst_response_s": burst_seconds,
                "incremental_marker_seen_after_fixture_launch_s": found - beginning,
                "last_absent_to_first_present_s": found - withheld,
                "distinct_sustained_fixture_lines_seen": len(sustained),
                "repeated_burst_samples": len(repeated_rss),
                "repeated_burst_window_s": time.monotonic() - beginning,
                "repeated_burst_rss_kib_min_max": [min(repeated_rss), max(repeated_rss)],
                "burst_records": len(burst_data["logs"]["data"]["records"]),
                "burst_fixture_retained_json_bytes": len(json.dumps(burst_data).encode()),
            }))
        print("Live fixture checks passed; Scuba listener closed.")
    finally:
        failures = []
        for container in reversed(owned):
            try:
                docker("rm", "-f", container)
            except subprocess.CalledProcessError:
                failures.append(container)
        assert not failures and not docker("ps", "-aq", "--filter", "name=" + prefix), "Disposable fixture cleanup failed."
        print("No matching disposable containers remain.")


if __name__ == "__main__":
    main()
