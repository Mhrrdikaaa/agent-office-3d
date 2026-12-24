# OpenCode integration

Agent Office 3D shows your real [OpenCode](https://opencode.ai) sessions as
characters in a 3D office. It does this through the **official OpenCode
adapter** (`server/adapters/opencode/`) fed by a small bridge integration
(`integrations/opencode/bridge.mjs`) that subscribes to the OpenCode v2 event
stream. Nothing leaves your machine: no telemetry, no cloud.

## How it works

```
OpenCode server ──GET /api/event (SSE)──► integrations/opencode/bridge.mjs
   (v2 event stream)                          │ whitelist + enrich context
                                              │ POST /api/events/opencode
                                              │ { v:1, source:'hook', ts, payload }
                                              ▼
                              Agent Office service ── adapter ── OfficeEngine
                                              │  WebSocket /ws
                                              ▼
                                        3D office
```

1. `opencode serve` exposes the v2 HTTP API. Its event stream at
   `GET /api/event` is SSE (`text/event-stream`); each message is
   `data: {"id":"evt_…","type":"<event type>","data":{…}}` with `: heartbeat`
   comments in between. The stream is authenticated with HTTP Basic
   (`opencode:<server password>`, printed by `opencode serve`).
2. The bridge connects to that stream, keeps only whitelisted fields, caches
   per-session context (parent session, cwd, model, tool names by call id),
   classifies errors locally into categories, and POSTs a sanitized payload
   per relevant event to `POST /api/events/opencode` with the Agent Office
   token from `~/.agent-office-3d/config.json` (timeout 1.5 s, never printed).
3. The OpenCode adapter re-validates the envelope and every field, then maps
   payloads to `NormalizedEvent`s for the shared `OfficeEngine`. A child
   session's permission request also produces a main-session
   `permission_prompt` notification, mirroring how Claude Code links a
   waiting subagent to its waiting main.

The bridge is a long-running subscriber, not a per-event hook: it reconnects
every few seconds while OpenCode is down, and when the stream ends (server
stopped, or `Ctrl+C`) it tells the office every still-known session is gone,
children first.

## Events and state mapping

| OpenCode event (v2) | Normalized event | Effect in the office |
| --- | --- | --- |
| `session.created` | `session.start` | Character appears, **available** |
| `session.created` (with `parentID`) | `subagent.start` | Subagent character linked to its parent, **working** |
| `session.execution.started` | `prompt.submit` | **working** (the prompt itself is never sent) |
| `session.tool.input.started` | `tool.start` | **working**, shows the tool name |
| `session.tool.success` | `tool.end` | Back to **working** if it was waiting |
| `session.tool.failed` | `tool.error` | Red badge + error count; user interrupts are warnings, not errors |
| `permission.asked` | `permission.request` | **waiting** (needs you) |
| `permission.replied` (`reject`) | `permission.denied` | Leaves **waiting** (back to working) |
| `permission.replied` (`once`/`always`) | — | Working again via the next tool/step activity |
| `session.execution.succeeded` | `turn.stop` / `subagent.stop` | **done**, then **available** / leaves |
| `session.execution.failed` | `turn.error` | **error** with the categorized kind |
| `session.execution.interrupted` (`user`/`inactivity`) | `turn.stop` / `subagent.stop` | **done** |
| `session.execution.interrupted` (`shutdown`) | `session.end` / `subagent.stop` | **disconnected** |
| `session.execution.interrupted` (`superseded`) | — | A newer execution takes over; no signal |
| `session.compaction.started` | `compact` | Activity feed entry |
| `session.deleted` | `session.end` / `subagent.stop` | **disconnected** |
| `session.idle`, `session.step.*`, `session.text.*`, `session.reasoning.*`, usage/rename/instruction updates | — | No signal (content is never forwarded) |

Time-based rules are the engine's (see [architecture.md](architecture.md#state-machine)):
`done` → `available` after 8 s for main agents, finished subagents leave after
~12 s, a `working` agent silent for 5 minutes becomes `unknown` (never
`error`), and a session with no events for 3 hours is removed.

## Privacy: exactly what is sent

The bridge whitelists fields locally and the adapter re-validates them, so
posting a raw payload full of secrets still yields clean events. The payload
sent to the service carries only:

| Field | Content |
| --- | --- |
| `type` | OpenCode event type (from the mapping table above) |
| `data.sessionID` / `data.parentID` | Session ids (parent only for child sessions) |
| `data.agentType` | Subagent agent label (child sessions only) |
| `data.cwd` | Session working directory (UI shows only the folder name) |
| `data.model` | Model id (cached from `session.step.started` / session creation) |
| `data.id` | Tool-call id (`tool.*` events) |
| `data.toolName` | Tool name, enriched by the bridge on completion events; for permissions, the short `action` word only |
| `data.errorKind`, `data.isInterrupt` | Locally categorized error kind for failed events |
| `data.reason` | `session.execution.interrupted` reason enum |
| `data.reply` | `permission.replied` decision enum |

**Never sent:** prompt text (including inbox payloads and auto-generated
session titles), tool inputs (commands, file paths as arguments, file
contents, edits, search patterns) and outputs, assistant/reasoning text,
permission `resources`/`message`/`source`, and raw error messages or
responses (the bridge inspects an error's `type`/`status`/bounded message
locally only to pick a category such as `timeout`, `rate_limit`,
`permission`, `authentication_failed`, `server_error` or `other`).

## Setup

See [`opencode-bridge/README.md`](../opencode-bridge/README.md) for the
step-by-step commands (start Agent Office, start `opencode serve`, run the
bridge). Configuration is via environment: `OPENCODE_URL` (default
`http://localhost:4096`), `OPENCODE_SERVER_PASSWORD` (optional; the password
printed by `opencode serve`), and `AGENT_OFFICE_PORT`. The Agent Office token
is read from `~/.agent-office-3d/config.json` and never printed.

## Limitations (honest list)

- **Live-only.** The event stream has no replay: sessions that were already
  running before the bridge connected appear on their next event, and a
  child session whose `session.created` was missed is shown as a main
  session until it is recreated.
- **Waiting needs a prompt.** `permission.asked` only fires when OpenCode
  actually asks. Headless `opencode run` sessions under permissive
  configurations may auto-allow tools without asking, so the *waiting* state
  is best observed from an interactive TUI session.
- **No form/question mapping.** Interactive forms (`form.*`) are not yet
  mapped to a waiting state.
- **Approved permissions rely on follow-up activity.** `once`/`always`
  replies emit nothing by themselves; the agent returns to *working* with
  the next tool/step event.
- **Subagent tool calls** are shown by tool name only; the launching prompt
  is never forwarded, so subagent task titles are not displayed.
- The bridge must keep running next to your OpenCode server; stopping it
  (or the server) disconnects the characters, by design.
