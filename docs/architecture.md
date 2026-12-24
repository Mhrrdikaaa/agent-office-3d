# Architecture

Agent Office 3D is a small pipeline that runs entirely on your machine:

```
┌──────────────┐  hook event JSON   ┌────────────────────────┐  POST /api/events/claude-code
│ Claude Code  │ ─────(stdin)─────► │ claude-code-hook.mjs   │ ── x-agent-office-token ──┐
│ (any number  │   async, never     │ whitelist + sanitize   │    { v:1, source, ts,     │
│  of sessions)│   blocks           │ always exit 0          │      payload }            │
└──────────────┘                    └────────────────────────┘                           │
                                                                                         ▼
┌──────────────────────────────┐   WebSocket /ws    ┌─────────────────────────────────────────┐
│ Browser: React app           │ ◄───────────────── │ Local service (Node, 127.0.0.1:4317)    │
│  zustand store               │  hello + snapshot  │  security: token, Host, Origin, limits  │
│  React Three Fiber office    │  agent.upsert      │  adapter (claude-code) → NormalizedEvent│
│  sidebar / panels / settings │  agent.remove      │  OfficeEngine (shared/engine.ts)        │
└──────────────────────────────┘  activity, pong    │  static UI from dist/                   │
                                                    └─────────────────────────────────────────┘
```

Demo mode replaces the hook + service half with an in-browser simulator that feeds the **same**
`OfficeEngine`, so both modes behave identically.

## Components

| Component | Path | Responsibility |
| --- | --- | --- |
| Hook script | `integrations/claude-code/hook.mjs` | Zero-dependency Node script run by Claude Code. Reads stdin (≤ 1 MiB / 3 s), keeps whitelisted fields, classifies tool errors locally, POSTs with a 1.5 s timeout, always exits `0`, never writes stdout. Copied to `~/.agent-office-3d/bin/claude-code-hook.mjs`. |
| Installer | `scripts/hooks.mjs`, `scripts/lib/claude-settings.mjs` | Adds/removes one async hook entry per event in the chosen settings file, with backups, atomic writes and an ownership marker. |
| Setup / start / dev | `scripts/setup.mjs`, `scripts/start.mjs`, `scripts/dev.mjs` | Guided setup; start the bundled service and open the browser; dev mode with Vite + service auto-restart. |
| Paths & config | `scripts/lib/paths.mjs` | Data dir (`$AGENT_OFFICE_HOME` or `~/.agent-office-3d`), `config.json` with port + random token, port override. Also read (never created) by `vite.config.ts` so the dev proxy targets the same port. |
| Pre-flight checks | `scripts/lib/preflight.mjs` | Missing dependencies, "is the port free?", "is it Agent Office answering?" — used by setup/start/dev and the service CLI for clear messages. |
| Local service | `server/app.ts`, `server/index.ts`, `server/core/*` | `node:http` + `ws`. Ingest endpoint, health/state endpoints, static file server for `dist/`, WebSocket hub, security checks, body limits, rate limiting. Bundled to `dist-server/server.mjs` with esbuild. |
| Adapters | `server/adapters/*` | Convert provider payloads to `NormalizedEvent`s. Claude Code and OpenCode are implemented; Codex, Gemini CLI and OpenClaw are registered stubs. See [adapters.md](adapters.md). |
| Protocol | `shared/protocol.ts` | `NormalizedEvent`, `AgentSnapshot`, `ActivityEntry`, WebSocket `ServerMessage` / `ClientMessage`, constants. No Node or DOM APIs. |
| Engine | `shared/engine.ts` | Pure, deterministic state machine: `ingest(event)`, `tick(now)`, `snapshot()`, `subscribe(change)`. Assigns desks, names, colors; derives states; keeps activity. |
| Data sources | `src/data/*` | `useDataSource('live' \| 'demo')`: WebSocket client with reconnect, or the demo simulator. |
| Store | `src/state/store.ts` | zustand store: connection, agents, activity, selection, follow, filters, settings, camera commands. |
| Office UI | `src/app/*` | Top bar, sidebar, detail panel, settings, offline overlay, keyboard shortcuts. |
| 3D scene | `src/office/*` | Procedural office, characters, desk/lounge navigation (A* on a grid), camera. |
| Landing | `src/landing/*` | Public site with a lazily loaded live demo preview. |
| i18n | `src/i18n/*` | Tiny dictionary-based i18n (EN, PT-BR). |

## Data flow

1. Claude Code fires a hook (e.g. `PreToolUse`) and runs
   `node ".../claude-code-hook.mjs" --agent-office-3d` in the background (`async: true`).
2. The hook builds a sanitized payload and sends
   `POST http://127.0.0.1:<port>/api/events/claude-code` with header `x-agent-office-token` and body
   `{ "v": 1, "source": "hook", "ts": <epoch ms>, "payload": { ... } }`.
3. The service checks Host, Origin, token, size and rate; the Claude Code adapter validates every
   field again and returns zero or more `NormalizedEvent`s.
4. `OfficeEngine.ingest()` updates agents and activity and emits changes.
5. The WebSocket hub broadcasts `agent.upsert`, `agent.remove` and `activity` messages. New clients
   receive `hello` with a full snapshot. A timer calls `engine.tick()` for time-based transitions.
6. The browser applies messages to the zustand store; the 3D scene and panels re-render.

## State machine

| State | Entered when | Leaves when |
| --- | --- | --- |
| `available` | `SessionStart`; `idle_prompt` notification; 8 s after `done` (main agents) | a prompt, tool or permission event |
| `working` | `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubagentStart`, activity inside a subagent, after a permission is resolved | `Stop`, a waiting event, an error, inactivity |
| `waiting` | `PermissionRequest`; `Notification` of type `permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog`, `agent_needs_input` | the next tool / prompt event, `PermissionDenied` |
| `done` | `Stop` (main), `SubagentStop` (subagent) | main → `available` after 8 s; subagent → leaves after ~12 s |
| `error` | `StopFailure` (rate limit, auth, billing, server error…) — **only real failures** | the next prompt / tool event |
| `disconnected` | `SessionEnd` (session and its subagents); finished subagents leaving | removed after 10 min (sessions) / a few seconds (subagents) |
| `unknown` | `working` with no events for **5 minutes** | the next event. **Never** treated as an error |

**Cleanup timing.** Agents leave the office in three ways:

| Situation | What happens |
| --- | --- |
| `SessionEnd` received | The session and all its subagents (working, waiting or `unknown`) become `disconnected` at once; subagents are removed a few seconds later, the session after **10 minutes**. |
| Subagent finished (`SubagentStop`) | `done` for ~12 s, then `disconnected`, then removed after ~8 s. |
| **No events at all for 3 hours** (any state) | The agent is **removed** — not marked as error or disconnected. Removing a session also removes its subagents. This cleans up terminals that were killed or closed without `SessionEnd`. |

Activity inside a subagent counts as activity of its session. If a removed session sends another
event later, it simply comes back as a new character. The limits are `EngineOptions`
(`sessionRemoveMs`, `subagentRemoveMs`, `staleWorkingMs`, `inactiveRemoveMs`; `0` disables the
3-hour cleanup); the browser demo uses its own, faster timings.

A failed tool (`PostToolUseFailure`) does not change the state to `error`: it shows a short red
badge and increments the error count; user interrupts are shown as warnings. Events older than the
current state are ignored (async hooks can arrive slightly out of order).

## Security model

- **Loopback only.** The service binds to `127.0.0.1`; binding elsewhere requires `--allow-remote` (the Host header check stays on; extra host names must be listed with `--allowed-host <name>`). `npm run dev` passes `--dev` so the Vite dev origin (port 5173) is trusted only in development.
- **Token.** Ingest requires the random 48-hex-character token from `config.json`, compared in
  constant time; it is never printed or logged.
- **DNS rebinding / CSRF.** `Host` must be a loopback name with the service port; `Origin` is
  checked against an allow-list for `/api` and `/ws`.
- **Read-only clients.** WebSocket clients may only send `{"type":"ping"}`.
- **Limits.** Body size limits and a fixed-window rate limiter cap floods.
- **Privacy by construction.** Sensitive fields are dropped in the hook process and re-validated by
  the adapter. See [privacy.md](privacy.md).
- **Hardened headers** on every response (`X-Content-Type-Options`, `Cross-Origin-Resource-Policy`,
  a restrictive Content Security Policy for the UI).

Threat model summary: [SECURITY.md](../SECURITY.md).

## Build targets

| Target | Command | Output | Base path | Data source |
| --- | --- | --- | --- | --- |
| Local app | `npm run build:app` (part of `npm run build`) | `dist/` | `/` | live (default) or demo |
| Local service | `npm run build:server` (part of `npm run build`) | `dist-server/server.mjs` | — | — |
| GitHub Pages | `npm run build:pages` (`vite build --mode pages`) | `dist-pages/` | `/agent-office-3d/` | **demo only** |

The global define `__DEPLOY_TARGET__` (`'local' | 'pages'`) switches behavior: the Pages build
forces demo mode, hides live-only actions and never opens a WebSocket. Routing uses the URL hash
(`#/office`, `#/office?demo=1`, `#features`), so GitHub Pages needs no rewrites.

## Directory map

```
agent-office-3d/
├─ integrations/claude-code/hook.mjs   hook script copied to ~/.agent-office-3d/bin/
├─ integrations/opencode/bridge.mjs    OpenCode v2 SSE bridge (POST /api/events/opencode)
├─ server/                             local service (TypeScript, bundled with esbuild)
│  ├─ adapters/                        provider adapters + registry
│  └─ core/                            security, body, rate limit, static, ws hub, log
├─ shared/                             protocol.ts + engine.ts (server AND browser)
├─ src/                                React app
│  ├─ landing/                         public landing page
│  ├─ app/                             office shell (top bar, sidebar, panels)
│  ├─ office/                          3D scene (procedural models, navigation, camera)
│  ├─ data/                            live WebSocket client + demo simulator
│  ├─ state/                           zustand store
│  └─ i18n/                            EN + PT-BR dictionaries
├─ scripts/                            setup, start, dev, hooks, uninstall, simulate, build-server
├─ tests/                              Node tests + real anonymized Claude Code fixtures
├─ docs/                               documentation
├─ examples/                           example config and Claude Code settings
└─ .github/                            CI, Pages deployment, templates, Dependabot
```
