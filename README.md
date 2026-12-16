# 🤿 Scuba

*Follow every move. Trace every bubble.*

Scuba is a local observability tool in design for people who run coding agents in containers. The first question it aims to answer is simple. **What has my agent been doing while I was away?**

**Status — design and feasibility.** There is no runnable release yet. We are exploring which actions Scuba can reliably observe during a live session.

## A dive in 30 seconds

Imagine returning to a coding session and seeing a bright trail between an oyster and a shell. Your agent keeps moving between a file and the terminal. Select the trail to see three edits to the same file, each followed by a test run. Open the last run to check whether the tests passed.

That is the idea behind the Aquarium. The picture helps you spot a pattern. The Inspector lets you check the evidence.

| In the Aquarium | In the Inspector |
| --- | --- |
| 🐠 Fish | The selected agent session |
| 🦪 Oyster on the reef | A file operation reported by a tool |
| 🐚 Shell | A command and its recorded result |
| 🐙 Octopus | An MCP tool call |
| 🪼 Jellyfish | A recorded model interaction |
| 🫧 Bubbles and trails | Activity and the sequence of recorded events |

## First release target

- Browse local Docker containers on an Apple Silicon Mac. Pick one by name or ID.
- Inspect one Claude Code session while keeping its normal terminal interface.
- Follow tool calls, results and workspace changes. Compare them with container resource use and reported tokens.
- Switch between the live Aquarium, a trail over time and the underlying event details.
- See which sources are available, where coverage ends and when an attribution is uncertain.

Scuba will run locally in observation mode. Existing logs can contain private work. The proposed default keeps minimal metadata and leaves raw content out of persistent storage. A visible file read followed by network traffic cannot establish what left the machine. Payload inspection, automatic intervention and AI analysis are outside the first release.

## Companion project

[Fishbowl](https://github.com/EmanHerawy/Fishbowl) runs agents in Docker with separate profiles and workspaces. It is Scuba’s first reference environment. Both projects are independent. Scuba’s design also covers containers launched without Fishbowl.
