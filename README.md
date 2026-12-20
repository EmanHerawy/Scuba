# 🤿 Scuba

*Follow every move. Trace every bubble.*

**What did my coding agent do while I was away?** Scuba is a local observability tool for coding agents running in Docker. Its goal is to help you follow an action from the agent’s request to the tool’s result, then check what changed on your machine.

**In development.** There is no runnable release yet. The three screens below are design concepts with illustrative data. They will be replaced with screenshots of the working app as each view becomes available.

## Follow a dive

![The Aquarium showing a trail from a file to the shell, a failed check in the activity feed and separate permission and execution times](docs/images/aquarium.png)

Imagine the fish keeps swimming between an oyster and a shell. Select the trail to find the file the agent edited and the check it ran. Open the failed check in the Inspector. In this example, the permission check took **10.090 seconds** and execution took **36 milliseconds**. The time spent checking permission alone cannot tell you who approved the action.

| Aquarium element | What to look for |
| --- | --- |
| Fish | The selected agent session |
| Oyster reef | File operations reported by tools |
| Shell | A requested command and its recorded outcome |
| Octopus | A recorded MCP tool call |
| Jellyfish | A recorded model interaction |
| Bubbles and trails | Activity and its order over time. A trail alone cannot prove data transfer. |

<details>
<summary><strong>Tanks</strong> · Find a container by name or ID</summary>

![Tanks concept with Docker connection status, container search, filters and a list of running and stopped containers](docs/images/tanks.png)

Start with the containers on your local Docker engine. Check the name, image and state before diving in. A running container may have no active agent session.

</details>

<details>
<summary><strong>Agent Passport</strong> · Review permissions and sensitive activity</summary>

![Agent Passport showing observed decisions and a sensitive file read with its contents hidden](docs/images/access.png)

Follow a request to read a sensitive file. Inspect the reported decision and whether a result came back, without revealing the secret. When the source cannot identify the actor, Scuba will show that uncertainty.

</details>

## First release target

- Browse local Docker containers on an Apple Silicon Mac and inspect one at a time.
- Follow one Claude Code session while keeping the agent’s normal terminal interface.
- Compare reported tool calls with sampled processes, resource use and changes in an approved workspace.
- Inspect approval sources and timing when optional local telemetry is available.
- See which sources are missing, stale or incomplete.

## Optional approval capture

[Codex approval capture](docs/approval-capture.md) explains how a stdio App Server client can record decision metadata and timing. Ordinary rollout files may omit these fields.

## Your data and your choices

Scuba is designed to run locally with minimal retained metadata. You choose which session and workspace to observe. A full-file snapshot can be expensive, so refresh is manual by default. Scheduled refresh requires an interval and a transfer budget.

Ordinary logs and process samples can miss short-lived commands and indirect file reads. A file change alone cannot establish who made it. Network payload inspection, automatic intervention and AI analysis are outside the first release.

## Companion project

Fishbowl runs agents in Docker with separate profiles and workspaces. It is Scuba’s first reference environment. Scuba is designed to work independently with containers launched by other means.
