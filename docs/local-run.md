# Run Scuba locally

From the checkout root, run:

```sh
npm ci
npm run build
cargo run --locked
```

Scuba listens at `http://127.0.0.1:4000` by default. To use another port, run
`SCUBA_PORT=4100 cargo run --locked`. If the selected port is already in use,
Scuba exits with an error. Set `SCUBA_PORT=0` to request a temporary port.

Open the printed loopback address directly in your browser. Select a local Unix socket using the Docker CLI context or `DOCKER_HOST` before launching. Scuba keeps that endpoint for the duration of the process. Changes to the selected context require a relaunch.

Compare the Tanks list with `docker ps -a` using the same endpoint. Search by name or ID, select a row, check its full ID and state, then select **Tanks** to return to the inventory. Use **Refresh** to update observations. Press Ctrl-C to stop the Scuba process.

Scuba reads Docker inventory and selected-container metadata. It serves its interface locally and keeps observations in browser memory.

## Run the local smoke checks

After the build, run `cargo build --locked` and `python3 tests/local_smoke.py`.
Add `--browser` for the headless Chrome walkthrough. This uses a disposable browser
profile and Unix socket and does not require Docker Desktop. Set `CHROME_BIN` if
Chrome is installed elsewhere.

## Observe a selected container

Open a container to start Docker monitoring automatically. Use **Monitoring** to stop
or start collection and adjust the optional sources. **Check now** takes one sample
while monitoring is stopped. Continuous collection waits three
seconds after each completed response. The process and stats interval is a minimum
start-to-start spacing of 10 seconds by default. Choose 6, 10, 15 or 30 seconds.
Response duration and the browser's scheduling can increase the actual interval.
Stopping, returning to Tanks or closing the tab cancels the outstanding browser request and
its timer. Each server collection is request-scoped with timeouts and owns no
background observer. If a connection cannot be interrupted immediately, the
sequential Docker budgets total up to 18 seconds for an in-flight sample, excluding
response serialization. A same-name replacement requires a new selection.

The app checks the runtime before and after a multi-source sample. It discards source
data when the runtime changes during the sample and clears current process and metric
history when it observes a new runtime. Each activity has a source, container ID,
runtime start, receipt time, reported time when available, status and evidence label.
Process appearances and disappearances are inferred from snapshots. Account for clock
differences by comparing times from the same source. Uptime uses Docker stats or
the reported finish time and is unavailable when those timestamps are missing.

Recent and newly observed Docker logs are read as overlapping tails of up to 80
Docker lines. Fast bursts can exceed the window, identical entries with missing or
matching timestamps may be ambiguous, and exec-only output can be absent. Docker
TTY output is merged. Partial, malformed, oversized and terminal-control records
may be withheld. Best-effort masking covers recognizable key names and selected
credential formats. Unlabelled or unfamiliar secrets may remain visible. Avoid
observing workloads whose output should not be displayed.

The browser retains up to 300 activity entries, 512 process rows and 30 resource
samples for the selected container. Data is dropped on Surface. Process identities
use the daemon PID, name and reported start when available. Rapid PID reuse can
remain ambiguous. Memory usage is Docker's reported usage and may include cache.
CPU uses Docker's sample counter deltas. Network rates use same-runtime Docker
sample timestamps and are unavailable across detected resets. Stats describe the
whole container.

For opt-in checks with a local Docker daemon and existing `busybox:1.37`, run
`PYTHONDONTWRITEBYTECODE=1 python3 tests/live_observation.py` after the build. The
script creates uniquely named, network-disabled fixtures and removes its own
containers on exit.

## Agent Passport

Scuba checks the container's PATH for the Codex, Claude and Kimi executables
as its configured user. An executable can be found even when no agent process
is running. Open a detected agent in Tanks to locate its supported sessions.
The passport refreshes every 15 seconds
while it is open. The Refresh button also triggers a new check. No file path or
manual import is required.

For Fishbowl Codex and Claude containers, discovery runs a fixed, unprivileged
`find` command in the selected running container. Scuba reads the selected
JSONL file through Docker. Large files use a bounded beginning and end window.
The page reports when history is partial, when a profile file predates the
current run, and when discovery is unavailable. Kimi identity is supported,
but its session format is not yet supported.

Executable discovery uses the container's configured user and PATH. Session version, model and
permission settings come from the recorded session. Docker mount and isolation
settings describe the container boundary. A profile volume can be shared across
runs, so a recently modified file does not prove which process wrote it.
Individual approval decisions and indirect file reads may be absent from
session records. File requests inferred from code-mode submissions are marked
as inferred.

Overview shows the selected container and agent settings alongside recent
activity. Select an activity type to filter the list, or select reported errors
or sensitive requests. Open Filters to show or hide user messages, assistant
messages and tool calls, or to narrow by tool, outcome, file activity and time.
Search records or expand one to inspect its request and returned output. Counts
cover retained session records. File operations in the session are requests,
and their execution may require separate evidence. The sensitive-file filter
matches names commonly used for credentials and configuration. Open its guide
to see the patterns and expand a record to see why it was flagged. Name matching
can miss sensitive files and can flag harmless ones.

Sessions and Explore also provide a conversation and tools timeline. The full
timeline groups records by turn.

Code-mode requests are identified from literal tool calls in submitted code.
Dynamic arguments and conditional execution may be unavailable. When a shell
exit code is printed by the code, the timeline identifies it as reported in
code output. A returned result alone does not establish success. Sensitive
file requests and their output are hidden, and recognizable credentials are
masked. Unlabelled private data may still appear in expanded records.

## Network

The Network tab summarizes received and sent bytes from Docker stats, network
membership and recent comparable sample intervals. Rates require two samples
with increasing timestamps and counters. Disabled or stopped monitoring shows
the last available sample.

These counters cover the container interfaces. They do not identify individual
connections, endpoints, processes or transferred content.

## Permission sources

Overview separates the settings recorded by the agent from Docker’s container
and mount settings. A sandboxed command is subject to the applicable agent
sandbox, Docker configuration and operating system file permissions. Approval
prompt settings describe which prompts may appear. They do not establish
whether an action was approved.

Docker check time, session check time and session file modification time are
shown separately. A profile session may belong to another container run.

## Aquarium

The Aquarium shows the latest collected profile session. The profile can be
shared across container runs, so its association with the current run may be
unverified. A warning appears when the file predates the run or collection
becomes unavailable.

The fish represents the selected session. The oyster reef marks file requests,
the shell marks commands, the octopus marks MCP requests, and the jellyfish
marks model interactions. The same fish artwork is used throughout Scuba.
User messages and other tools use labeled icons. Commands show a recorded
exit or result badge when available.
The journey shows recorded events in time order. Scroll horizontally and
vertically or drag the water to explore. The time ruler stays at the top.
Depth separates requests within a turn, and later turns appear below earlier
ones. Follow the fish with Play journey, or move the position slider. Fit turn
zooms to the current turn when it fits in the available space.

Bright bubbles trace chronological order. Branches connect related requests.
Dashed branches mark inferred grouping or requests found in submitted code or
command text. A dashed file request does not establish execution or file
access. Time spacing is expanded for readability.

File names and paths are checked against the same patterns used in Overview.
A flagged name can be a false positive, and sensitive files can go unflagged.
Scuba does not inspect file contents to determine sensitivity. Hover or focus
a node for the reason and available outcome. A trail alone cannot prove data
transfer.

While Aquarium is open, live watch checks the selected profile about every
two seconds after each check completes. New recorded events move the fish
when Follow latest is enabled. Click any item to inspect it while checks
continue. Follow latest returns to the newest record and shows the number of
new records received while browsing. Pause live stops Aquarium checks until
Go live is selected. Other views continue their normal 15-second refresh.
Updates depend on when the agent writes its session file. Scuba cannot see
unrecorded actions, and a profile can belong to another container run.

Unchanged profile revisions use a conditional request to avoid downloading
the session again. Live watch can temporarily show stale data if the source
is unavailable and resumes checks automatically.
