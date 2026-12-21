# Scuba

Scuba is a local browser interface for exploring coding-agent sessions and Docker containers. Browse recorded conversations and tool requests, inspect file and web activity, and view container resources and settings in one place.

![Aquarium showing a coding-agent session timeline](docs/images/aquarium.png)

## Getting started

Scuba requires a local Docker engine accessible through a Unix socket, the Docker CLI, a stable Rust toolchain, and Node.js 22.12 or newer.

From the repository root, run

```sh
npm ci
npm run build
cargo run --locked
```

Open [http://127.0.0.1:4000](http://127.0.0.1:4000) in your browser. To use another port, set `SCUBA_PORT` when starting Scuba. Set it to `0` to choose an available port and use the address printed in the terminal.

Scuba uses the selected Docker CLI context. You can also select a local Unix socket with `DOCKER_HOST` or choose a context with `DOCKER_CONTEXT`.

In **Tanks**, select a container and open its **Agent Passport** to browse available sessions. The [local run guide](docs/local-run.md) covers container monitoring and session navigation.

## Explore Scuba

### Tanks and View Tank

**Tanks** lists local containers. Search by name or ID, filter by state, or show containers with detected agents.

![Tanks showing running and stopped containers](docs/images/tanks.png)

Open **View Tank** for container details. The Overview shows the environment, resource usage and access settings. Storage shows mounts, Network shows configuration and traffic counters, and Processes shows sampled processes and available container logs.

![View Tank showing environment, resources and access boundaries](docs/images/tank-details.png)

Use **Monitoring settings** to control collection of logs, processes and metrics. Docker samples describe the whole container. Network counters do not identify individual connections or their contents.

### Agent Passport

The **Agent Passport** shows the detected agent, available profile settings and discovered sessions. Inspect settings for permissions, MCP servers, skills, plugins, instructions and hooks. Search sessions and select **Dive** to open one.

![Agent Passport showing profile settings and permissions](docs/images/passport.png)

Scuba supports Codex CLI and Claude Code session records in supported container profiles. Kimi Code can be identified, but its session format is not supported.

### Overview, Activity and Aquarium

- **Overview** summarizes the selected session, workspace, permissions and recent activity.
- **Activity** groups messages and tool records by turn. Search or filter records by type, outcome, file activity and time. Expand a record to inspect its input, output and available evidence.
- **Aquarium** presents recorded events as a timeline. Select an event to inspect it, play the journey, zoom, or follow new records. Dashed links indicate inferred relationships.

In Aquarium, the fish represents the session. Shells mark commands, oysters mark file requests, octopuses mark MCP requests and jellyfish mark model interactions.

When Codex collaboration records are available, select **Agent communications** to view agents in separate columns. Arrows show recorded sender and receiver relationships. Select an operation to inspect its recorded message and result, or choose **Show agent activity** to include each available session’s activity. Linked sessions are limited to 12 sources and three levels.

Small fish in the Aquarium scene represent recorded subagents. A light pulse marks a recorded request or returned result. Select a fish to inspect its session activity or open the full session when available.

The **Inspector** shows the selected event’s overview, input, output, access and evidence.

![Inspector showing a command and its recorded outcome](docs/images/inspector-full.png)
![Inspector showing a command and its recorded outcome](docs/images/inspector.png)

Live updates depend on the agent writing session records. Scuba marks unavailable or partial sources where possible.

### Session Insights and approvals

Open **Session Insights** from Overview or Activity to review approval and timing evidence, token usage, and context and compaction records when available. Breakdowns can link to the corresponding activity.

![Activity showing a recorded client approval and response time](docs/images/activity-approval.png)

Approval decisions and wait times may be absent from Codex rollout files. The optional [Codex approval capture](docs/approval-capture.md) records decision metadata and client response time through a local App Server proxy. A client response does not establish whether a person answered the prompt.

### File and web access

**Access** groups recognizable file interactions and web requests. Expand the folder tree or open an item to review its history, evidence and reported outcome. Use **View in Activity** to open the corresponding record.

![Access showing an expanded folder tree and recorded file actions](docs/images/access-folders.png)

![File interaction history showing reported changes](docs/images/access.png)

Web activity includes recorded searches and page requests when available. Search results are labeled separately from page-open requests. Requests inferred from commands or submitted code are marked as possible. Sensitive filename patterns help flag records for review and can miss some files.

![Access showing an open request for the Wikipedia Octopus page](docs/images/web-access.png)

### Instructions, capabilities and subagents

Open **Data sources** to see available session sources, including instructions, skills, plugins, hooks, subagents and token usage. When a child session is available, open it or inspect its recorded result.

![Data sources showing instructions, skills, plugins, hooks and an expanded subagent record](docs/images/session-sources.png)

**Instructions & Memory** lets you inspect discovered instruction and memory files, review recorded interactions, and compare available Git revisions.

## Data and limitations

Scuba reads container metadata and available session files through Docker. Observations are kept in browser memory. Session records, process snapshots and log windows may be incomplete. A profile can be shared across container runs, so a session file may not be associated with the current run.

Scuba is an inspection tool and does not enforce agent permissions. Secret masking covers recognizable patterns and may miss private data. Avoid monitoring workloads whose output must remain private.
