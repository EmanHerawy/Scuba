# Codex approval capture

Scuba reads approval metadata from an optional local App Server client capture. Ordinary Codex rollout files often omit approval decisions and response timing. Historical decisions cannot be recovered from command success or failure.

The capture follows the [Codex App Server approval protocol](https://developers.openai.com/codex/app-server/).

## Enable capture

For a client that launches Codex App Server over stdio, launch the proxy as its server command. For example, configure the client to start

```sh
node /path/to/Scuba/scripts/codex-approval-capture.mjs -- codex app-server
```

The proxy forwards JSONL bytes unchanged in both directions. The existing client continues to handle approvals. Run it in the same container and with the same `CODEX_HOME` as the Codex server. Scuba looks for `scuba-approvals/<thread-id>.jsonl` under the selected verified profile's Codex home. No existing client or Codex configuration is changed automatically.

## Recorded evidence

The proxy stores request identifiers, method, timestamps, the client response category and monotonic request-to-response duration. It does not store prompts, commands, tool arguments, permission contents or response text. Local files are created with owner-only permissions. Capture errors leave protocol traffic unchanged.

An exact, unique item ID links a capture to an operation. Requests without an item ID, including many MCP elicitation requests, appear under Data sources → Approval history as unlinked. An unanswered request cleared by the server has no decision or response duration. A client can answer automatically, so the capture cannot identify a human reviewer or measure time spent reading a prompt. Session grants do not establish reuse for later operations without an explicit linked record.

Capture files are local and unsigned. Anyone with access to the Codex home can alter them. Scuba reads at most 256 KiB per selected session. For larger files it reads a bounded beginning and end and marks the history as partial. Events in the middle may be missing, including responses to earlier requests. Archive old capture files when needed. The proxy does not attach to existing App Server processes or support WebSocket transport.
