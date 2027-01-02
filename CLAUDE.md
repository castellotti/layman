# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Build both packages
pnpm build              # or: make build

# Local development (hot reload, runs both packages in parallel)
pnpm --parallel -r dev  # or: make dev

# Type check
pnpm -r typecheck       # or: make typecheck

# Run tests
pnpm -r test            # or: make test

# Run a single test file
cd packages/server && pnpm test -- src/events/classifier.test.ts

# Container workflow (primary way to run Layman against a real session)
make docker-stop docker-build docker-run   # rebuild and restart
make docker-logs                           # follow container logs
make docker-status                         # check container state
```

These targets drive Docker or Podman: `CONTAINER_ENGINE` auto-detects (Docker preferred when
both are installed, Podman otherwise) and is overridable, e.g. `make docker-run CONTAINER_ENGINE=podman`.
See `docs/development.md` → Container engine.

After any server or web change, you must rebuild the container image for changes to take effect — the container runs from built artifacts, not source.

## Architecture

Layman is a pnpm monorepo with two packages:

- **`packages/server`** — Fastify HTTP + WebSocket server (Node.js, TypeScript, compiled to ESM via tsup)
- **`packages/web`** — React SPA (Vite, Tailwind, Zustand)
- **`web-dist/`** — Vite output; server serves it as static files at `/`

### Supported agents

| Agent | Integration mechanism | Activation |
|---|---|---|
| Claude Code | HTTP hook POSTs to `/hooks/:eventName` + StatusLine relay | `/layman` slash command or auto-activate |
| Codex | Shell-script hooks via `~/.codex/hooks.json` | `@layman` skill |
| OpenCode | Bidirectional plugin (`packages/opencode-plugin`) | `/layman` slash command |
| Mistral Vibe | Passive file watcher on `~/.vibe/logs/session/` | `/layman` slash command |
| Cline | Shell-script hooks in `~/Documents/Cline/Hooks/` | `/layman` workflow in Cline |
| pi | TypeScript extension at `~/.pi/agent/extensions/layman/index.ts` | `/layman` slash command or auto-activate |

Per-harness installation, activation, capabilities, and the architecture/implementation detail are
in **`docs/harnesses/<harness>.md`** (each has an "Architecture & implementation notes" section that
holds the deep detail this file used to carry). The passive **glove** sandbox monitor — a read-only
extension, not a harness — is documented in **`docs/extensions/glove.md`**, and the **Styx** Matrix
views (an extension too, drawing the destinations a session reached) in **`docs/extensions/styx.md`**. **Silica** (the knowledge store of the records, checked by a Silica service) is
documented in **`docs/extensions/silica.md`**. **Open WebUI** is
an extension as well (a chat front end, not a coding agent; Settings → Extensions), documented in
**`docs/extensions/open-webui.md`**; its sessions keep `agent_type: 'open-webui'`, so recorded history never moves. Keep harness- and
glove-specific detail in those files; this file keeps only the shared pipeline and cross-cutting
decisions, with pointers.

### How data flows

Each harness reaches Layman by a different mechanism. The summaries below are the shared pipeline;
per-harness event lists, blocking timeouts, and implementation/design notes are in the harness docs
linked above.

1. **Claude Code** (`docs/harnesses/claude-code.md`): HTTP POSTs to `/hooks/:eventName` (24
   registered event types) plus a StatusLine relay for session metrics. The hook handler in
   `packages/server/src/hooks/handler.ts` processes each event, calls `EventStore.add()`, and for
   blocking hooks (`PreToolUse`, `PermissionRequest`) calls `PendingApprovalManager.createAndWait()`
   which suspends until the user decides.

2. **Codex** (`docs/harnesses/codex.md`): shell-script hooks (`packages/server/hooks/codex/`,
   installed to `~/.codex/hooks/layman/`) that inject `agent_type: "codex"` and POST
   Claude-Code-compatible payloads to the same `/hooks/:eventName` handler — no separate handler
   needed.

3. **Cline** (`docs/harnesses/cline.md`): bash hooks POST to `POST /hooks/cline/:hookName`; the
   handler and translator in `packages/server/src/cline/` map Cline's format to Layman's internal
   types, then reuse the same pipeline.

4. **Mistral Vibe** (`docs/harnesses/vibe.md`): passive watcher (`packages/server/src/vibe/watcher.ts`)
   polling Vibe's session JSONL. Watch roots come from `MonitorSource`s (item 4b), not hardcoded.

4b. **Monitor sources** (`packages/server/src/monitor/sources.ts`): a `MonitorSource` enumerates
   `WatchRoot`s (a harness log dir plus the agent type and an optional sandbox `label`) for the
   passive watchers, on demand, separating *where* to watch (a source) from *how* to parse (a
   per-format watcher). `NativeVibeSource`, `NativePiSource`, and `GloveSource` implement it; each
   passive watcher (`VibeSessionWatcher`, `PiSessionWatcher`, `ClaudeCodeSessionWatcher`) filters
   `roots()` down to the agent type it parses, so the single shared `GloveSource` instance feeds all
   three. Claude Code has **no native source** (hooks record native Claude Code; a native root would
   record it twice): `claude/watcher.ts` tails only glove-exported transcripts, read-only. A future passive
   harness adds a source plus a watcher and nothing else changes. Glove specifics:
   `docs/extensions/glove.md`.

   **glove v3 only** (`packages/server/src/glove/registry.ts`): the one reader of glove's home
   (`glove.home`, default `~/.glove`) for both `GloveSource` and the network views. A glove session is a
   directory the user chose; Layman reads only what its per-session **grants** export: **observe** →
   `observe/<id>/net/` and `observe/<id>/transcripts/` (the harness's transcript dir itself, harness taken
   from the registry row or `session.json`, never the layout); **filter** → `control/<id>/rules.json`,
   the one file Layman may write. The id (`<dirname>-<6 hex>`, glove's `ID_RE`) is the token everywhere,
   and `rules.json`'s `env` and `session` are both the id (schema still v1). `registry.json` is
   `{"v": 2, "sessions": [...]}`; a v1 array is a glove v2 home and is reported ("upgrade glove"), never
   read. A revoked filter grant leaves no trace on disk, so Layman remembers the last grant it saw
   (`net_sessions.filter_since`, migration 4, local only) — don't drop that column as unused. Orphans
   follow glove's `gc` rule, but a containerized Layman cannot see session directories, so it never
   claims "missing" for one it cannot stat.

4c. **pi passive watcher** (`packages/server/src/pi/watcher.ts`): tails pi's format-version-3 JSONL
   transcripts for glove-sandboxed pi (which cannot reach Layman over the network) and native pi with
   no live extension. Events go through the live path (read-time `timestamp`), so it also keeps the
   transcript's own times as `data.transcriptAt` / `data.transcriptCompletedAt`, and the parser's id as
   `data.transcriptEventId`, which is how a restart's replay skips what is already recorded (live ids are
   random, so without it every restart recorded a young session again). It also turns each message's
   `usage` into `session_metrics` (tokens by kind, and `ctx %` from glove's `session.json` `models`),
   once per batch that changed them. Design and reliability notes (why it never emits a trailing `tool_call_pending`,
   dedupe by committed id, tombstone resurrection) are in `docs/harnesses/pi.md`.

4d. **Network observability (glove)** (`packages/server/src/netobs/`, design
   in `docs/extensions/glove.md` → Network): tails each gloved session's `net/` (flows, exit, status) into a
   dedicated `NetStore` and `net:*` frames — **never `EventStore`** (same reason as live streaming).
   Rotated files are identified by content, not inode (Docker Desktop's bind mount changes inodes on
   rename). **Never make a network call keyed on gloved flow data**; tests in both packages enforce it (the web one also covers the Activity map's files, and `getJson` refuses anything but a `/api/` path when it runs).
   Client: data in `stores/netStore.ts` (never `sessionStore`, which must not re-render per delta);
   the selection (`netToken`, `netDest`) in `sessionStore` because the URL reads it. Which flows a
   dead gate left open is glove's rule (`ended_runs`, glove v3 `extensions/observe/netview.py`), ported in `NetStore` and held to it
   by a cross-check that runs glove's own function — change both or neither. State labels, colours and
   toggles come from one legend table (`NET_LEGEND` in `lib/net-format.ts`) that every view reads.
   `scope: lan` is not only the LLM (glove's ssh relay uses it too): name it by its tool
   (`isInferenceScope`), and Cut all covers what rides `lan`/`cloud` by `tool: llm` (both legs of an
   llm-auth call) and `tool: ssh`, never by scope, which no rule may name. A hop to a sidecar that goes
   on through another gate (`FlowFlags.hop`, the `llm` hop to llm-auth) is a local link whose bytes
   count once, at the next leg (design: glove.md → "llm-auth, the relays and downloads").
   glove's `scope: direct` is not always a leak: a flow through a corporate egress, or to a host in
   `glove.network.vpnDomains`, is a known VPN route (`FlowFlags.vpn`, set when a view is built, never
   stored or counted; `scope` stays glove's, so rules still match it). The web raises the untunnelled
   alarm only through `isUntunnelled` / `untunnelledFlows` (`lib/net-vpn.ts`), never `scope === 'direct'`
   (design: glove.md → "Known VPN routes").
   Rules: `netobs/rules.ts` is a port of glove's `policy.py` validator/evaluator (v3: `extensions/gate/netgate/`) and of its built-in
   `guard.check` (which refuses non-public proxy destinations by host shape and by in-tunnel IP before
   any rule, so a prediction must go through `predict()`, never `evaluate()` alone), held to both by a
   cross-check test that runs glove's own code; a write is confirmed only by glove's **hash rule**
   (`status.json` `rules.sha256` / `rules.last_rejected.sha256`), never by timestamps, and toggles show
   what the gate *enforces*, not what Layman wrote. The Map is fully offline: bundled Natural Earth land
   (lazy chunk) and geolocation only from a local MMDB file the user supplies (`netobs/geo.ts`), looking
   up only in-tunnel/literal destination IPs; the running-app check asserts every request goes to Layman.
   Geometry is pure and tested, components only draw: the Map's in `lib/net-geo.ts`, the Topology
   diagram's (columns, bands, the policy wall, the selected path's hops) in `lib/net-topology.ts`, and
   what Details says about any other box in `lib/net-topology-box.ts`.
   Trace joins a turn's tool calls to its flows in `netobs/correlate.ts` (pure; host + time, nearest
   start, search → fan-out, else Unattributed — never guessed; a kept-alive connection a later call
   rides is named in `openIds`, never claimed). Its Layman sessions are those whose
   `sessionName` is the glove session id. Call times come from the transcript (`data.transcriptAt` /
   `transcriptCompletedAt`, kept by the pi watcher) because a passive watcher's `timestamp` is when it
   *read* the call; without them a call joins by host only and is shown as approximate.
   Totals survive restarts as SQLite rollups (`netobs/persist.ts`, `history.ts`), written every 30 s
   while recording is on. They are kept with a watermark and a small carry list, and on restart the
   store subtracts what the re-read files already account for, so nothing is counted twice and
   traffic from deleted files is kept. A glove session whose files are gone is listed, history only.
   Change the counting only with `history.test.ts`, which restarts at every record.
   A **time range** (`net:subscribe { token, range }`, `netobs/range.ts`) is built on the server from
   glove's files into a fresh `NetStore`, never filtered from the live view or on the client: memory
   holds only the newest records, and the rollups' time axis (`net_hours`) is per hour and holds no
   flows. Keep it that way so a range and
   All records are counted by the same code. The only addition is the clip (a flow's bytes in a range
   are what moved during it), and `range.test.ts` holds a range around everything equal to All records.
   The part glove's files no longer hold is answered from `net_hours`, fed into that same store as kept
   history, up to a hand-over hour that is never in the future; move the hand-over only with the
   `range.test.ts` cases that fail when it is an hour off either way.
   A turn as a range ("Network for this turn") is one rule in two copies, like the turn rule: `turnSpan`
   (`lib/turn-range.ts`, the transcript and Prompts) and `turnEnd` (`netobs/trace.ts`, Trace's
   `TraceTurn.endedAt`). Change both or neither; on both sides "still running" means the glove gate is
   live, never the Layman session. The glove picker's order (`netPickerOrder`) must never depend on a
   session's latest record: a live gate writes records while idle, and the list reordered under the pointer.
   Design and rules: `docs/extensions/glove.md` → Network.

5. **OpenCode plugin** (`docs/harnesses/opencode.md`): a bidirectional plugin (`packages/opencode-plugin`)
   that receives events from OpenCode and can send prompts back, registered in
   `~/.config/opencode/opencode.json`.

5b. **pi extension** (`docs/harnesses/pi.md`): a single TypeScript file
   (`packages/pi-extension`) pi auto-discovers at `~/.pi/agent/extensions/layman/index.ts` and loads
   through jiti. It posts the same `/hooks/:eventName` payloads (`agent_type: "pi"`), is bidirectional,
   and is Layman's richest source (reasoning separated at the protocol level, live token streaming).

6. **EventStore** (`packages/server/src/events/store.ts`) — in-memory, max 10,000 events, emits `event:new` / `event:update` / `sessions:changed`. Also tracks active sessions (sessionId → cwd) via `trackSession()`. Events passing through the store are automatically scanned by the PII filter before storage.

7. **Session recording** (`packages/server/src/db/`) — SQLite database (`~/.local/share/layman/layman.db`, see `db/database.ts` and `config/paths.ts`) records all events for history and full-text search. Search uses SQLite FTS5 with a custom query parser supporting `+required`, `-excluded`, and `"quoted phrases"` operators.

8. **WebSocket** (`/ws`): On connect, server replays the last 100 events, all pending approvals, config, and current sessions list. After that, all changes are pushed as typed `ServerMessage` frames. The protocol is defined in `packages/server/src/types/index.ts` (server) and mirrored in `packages/web/src/lib/ws-protocol.ts` (client) — keep these in sync when adding message types.

9. **Analysis engine** (`packages/server/src/analysis/engine.ts`) — wraps Anthropic or OpenAI-compatible providers, supports `analyze()` (structured JSON → `AnalysisResult`) and `ask()` (free-form Q&A). Both return `{ text/result, tokens: { input, output }, latencyMs, model }`. Max 3 concurrent requests with a queue.

10. **PII filter** (`packages/server/src/pii/filter.ts`) — regex-based redaction covering 24 categories (emails, API keys, passwords, credit cards, JWTs, etc.). Applied at the EventStore level so all live events are covered regardless of source. Events that reach SQLite *without* the store — history import (`SessionRecorder.importSession()`) and the JSON file import — get the same filter through `SessionRecorder.setImportFilter()` (`filterEventPii`), keyed on the same gloved mark as the store (history import calls `markGloved` for a transcript from a glove root, so there is one source of truth); any new write path that bypasses the store needs it too. The store passes each event's session to its filters, which is how `glove.showIpAddresses` keeps IPv4/IPv6 in gloved sessions only (those a passive watcher marked with `markGloved` from a glove root, never "has a session name", which a renamed Claude Code session also has); a kept category's matches are parked behind placeholders while the other patterns run, because the phone pattern otherwise eats part of an IPv4 address.

11. **Client state** — Zustand store in `packages/web/src/stores/sessionStore.ts` holds all events, pending approvals, sessions list, active session filter, and investigation state. The `useEventStore()` hook at `packages/web/src/hooks/useEventStore.ts` applies session + UI filters on top.

12. **Drift monitoring** (`packages/server/src/drift/`) — Tracks two drift dimensions per session: *session goal drift* (is the agent still doing what the user asked?) and *rules drift* (is the agent following CLAUDE.md / AGENTS.md rules?). `DriftMonitor` accumulates user prompts and tool calls in a ring buffer, periodically sends them to the analysis engine (`assessDrift`), and EMA-smooths the returned percentage (alpha 0.3). Results map to four color levels via configurable thresholds (green/yellow/orange/red). At orange, `checkPreToolUse()` returns a reminder injected into the agent context; at red it can block via `PendingApprovalManager`. Individual drift findings can be dismissed as false positives — dismissed items are injected back into the LLM prompt to prevent re-flagging. State is broadcast to the web client via `drift:update` WebSocket messages and displayed in `DriftMonitorPanel` (dashboard) and `DriftBlockDialog` (blocking modal). Rules drift reads both `CLAUDE.md` (Claude Code / Cline) and `AGENTS.md` (other harnesses) via the `InstructionsLoaded` hook.

### Turns and addressable URLs

A **turn** is one `user_prompt` plus every event it owns up to (but not including) the next
`user_prompt`, and its response is the last `agent_response` in that window *that said something* —
an agent emits several interstitial messages between tool calls, and the final one is the answer.
The "said something" qualifier is not pedantry: a reasoning model emits one assistant message per
tool-calling step and pi records those for their reasoning alone (empty text, `thinking` set), so
taking the last one unconditionally let a trailing reasoning-only message blank out the answer in
the transcript, the export and TTS at once. A reasoning-only message is still used when the turn
produced nothing else, so an aborted turn keeps its reasoning.

The rule lives in **one place per package** and must stay in sync:
- `packages/server/src/turns/extract.ts` (server)
- `packages/web/src/lib/turns.ts` (client) — `pairFor()` in `event-pairing.ts` delegates to it

`TurnStore` (`packages/server/src/turns/store.ts`) reads recorded events from SQLite (the
in-memory `EventStore` caps at 10,000 and long sessions exceed it), falling back to the live
store for unrecorded sessions, and memoizes per session until a new event arrives.

**URL grammar** — `packages/server/src/export/urls.ts`, mirrored in `packages/web/src/lib/layman-url.ts`:

```
/                                    dashboard
/s/{sessionId}                       session transcript
/s/{sessionId}/t/{promptEventId}     a turn  ◀ the primary addressable form
/s/{sessionId}/e/{eventId}           a single event
/h/{id}  /b/{id}  /f/{id}            highlight / bookmark / bookmark folder
/k/{queryId}                         a kept Knowledge question (Silica; opens the tab on it)
?view=dashboard|logs|prompts|flow|activity|sessions   ?play=1   ?t=<ms>
?view=network|map|topology|trace&glove=<token>&dest=<host>   glove network views
  &from=<iso>&to=<iso|now>           …and their time range (pushes: Back returns to the previous one)
?view=matrix|matrix2d|matrix3d       Styx (Matrix views; matrix is the Godot frame), session views: /s/<id>?view=matrix2d
?view=gibson|gibson2d|gibson3d       Styx (Gibson views), session views too: /s/<id>?view=gibson2d
?view=knowledge                      Knowledge (Silica); not a session view (an old /s/<id>?view=knowledge is that session as its scope)
  &from=<iso>&to=<iso|now>           …and its own time range (replaces: a scope change is not a history step)
/?view=<session view>&glove=<token>  a session view on a glove session with no prompt yet (no Layman session to name)
```

Ids may be given as an unambiguous prefix of ≥8 characters; ambiguous prefixes return 409 with
the candidate list rather than guessing. Round-trip tests (`parsePath(buildPath(x)) === x`) in
both packages are what keep the two copies from drifting.

Read API (`packages/server/src/routes/turns.ts`, registered by one call from `server.ts`):
- `GET /api/sessions/:sessionId/turns` — turn list, text truncated at 2 KB
- `GET /api/turns/:sessionId/:promptEventId` — one turn; `?format=md` for markdown
- `GET /api/sessions/:sessionId/export` — `?format=md` or JSON; **the JSON shape is exactly what
  `POST /api/bookmarks/sessions/import` accepts**, so export→import round-trips
- `GET /api/resolve?id=` — resolves an id or prefix to its entity kind. Also returns `sessionId`
  for events/bookmarks/highlights and `promptEventId` for highlights, so `/b/` and `/h/` links
  become navigable in one request

Markdown serialization is shared by the API and any exporter: `packages/server/src/export/markdown.ts`
(pure, filesystem-free). `publicUrl` config (falling back to `hookUrl`, then `host:port`) is the
base for all generated links — never hardcode `localhost` in generated artifacts.

The SPA fallback in `registerPlugins()` serves `index.html` for any unmatched GET that isn't
`/api/*`, `/hooks/*` or `/ws`; without it, reloading a deep link 404s.

**Client-side routing** — `packages/web/src/hooks/useLaymanRoute.ts`, called once from `App.tsx`.
Two deliberately asymmetric directions:

- *inbound*, on mount and on `popstate`: `parsePath()` → `sessionStore.hydrateFromRoute()`.
- *outbound*, on every store change: `routeForState()` → `history.pushState`/`replaceState`.

`replaceState` is used when the addressed entity is unchanged (a view toggle) and `pushState` when
it changes (opening a session, selecting a turn), so Back leaves a session rather than unwinding
panel toggles. An event's address (`/s/<id>/e/<event>`) re-emitted as its session's is the
same place (`historyModeFor` replaces), or Back lands on the event address, which pushes the session again. A module-level `applyingRoute` flag stops the outbound half from overwriting a URL
the inbound half is still reading — without it, the default store state races hydration and
rewrites a deep link to `/` on mount.

`hydrateFromRoute` is the only place a route becomes view state, and `routeForState` the only place
the reverse happens. Anything hydration sets must be readable back out or a deep link decays on the
first re-render: that is why `selectedTurnPromptEventId` and `selectedHighlightId` live in the store
rather than in component state. `?play=1` and `?t=` are arrival-only and deliberately never
re-emitted. `?view=` maps to the internal `ViewMode` through the two tables in `sessionStore.ts`
(`viewNameForMode` / `viewModeForName`) — the only place the URL vocabulary and `ViewMode` meet.

### Live token streaming

Partial assistant output — text and reasoning, separately — pushed to the dashboard as it is
generated, plus a running token counter.

```
packages/server/src/stream/live.ts        LiveStreamStore: accumulate, redact, sweep
packages/server/src/hooks/handler.ts      POST /hooks/StreamDelta (fast path in the existing switch)
packages/web/src/components/logs/LiveStreamRow.tsx   the row pinned to the stream tail
```

**This deliberately bypasses `EventStore`.** Everything added via `EventStore.add()` is PII-scanned,
pushed onto a 10,000-entry ring, recorded into SQLite and broadcast — right for a tool call, ruinous
for a token delta, of which a local model produces thousands per turn. `session_metrics` set the
precedent: high-frequency data gets a dedicated map and a dedicated WebSocket message
(`stream:update` / `stream:end`), never the timeline. `/hooks/StreamDelta` still lives inside the
`/hooks/:eventName` switch so it inherits session tracking, agent-type resolution and the
activation gate — it just never calls `eventStore.add()`.

Three consequences worth knowing:

- **PII is applied to the accumulated buffer, not to each delta.** A secret routinely straddles a
  delta boundary — neither half matches on its own — so per-delta filtering would leak it whole.
  This is the same class of hole documented for `attachLaymans()` under `EventStore.setStringFilter()`.
- **Coalescing happens twice**: the producer batches at 100 ms / 256 chars, and the server coalesces
  per session at ~10 Hz before broadcasting. One fast producer must not saturate every connected
  dashboard, and the server must not re-amplify what the producer already batched.
- **`liveTokens.enabled: false` drops deltas at ingest, server-side**, and `showThinking: false`
  suppresses reasoning before it enters the buffer. A user who turns the feature off should stop
  paying for it, not merely stop seeing it.

The client clears a session's buffer both on `stream:end` *and* when the committed `agent_response`
arrives. Those are separate WebSocket frames with no ordering guarantee between them, so relying on
`stream:end` alone can render the partial and the finished text at once.

Three more things a live row must never do, each of which produced a stuck row before it was fixed:

- **A closed message stays closed.** A producer's final delta flush and its `done` flush are
  *independent* posts with no ordering guarantee — pi's `message_end` fires both back to back — and
  when `done` wins the race, the straggler looks exactly like the first delta of a new message.
  `LiveStreamStore` remembers closed messages for the length of the idle sweep and drops deltas for
  them. Without that, an assistant message consisting only of tool calls leaves a phantom row: no
  committed `agent_response` ever follows to clear it. The record is keyed by session **and**
  message, not one entry per session — a turn holds several assistant messages, and with only the
  latest remembered a straggler for A arriving after B had opened and closed sailed through the
  guard. A `done` naming a message other than the one currently streaming closes both.
- **`SessionEnd` closes the stream, server-side.** The extension's own closing flush rides the
  fire-and-forget path and is dropped by the exiting process — which is the whole reason `SessionEnd`
  is the one post it awaits. Trusting the delta means a harness quit mid-generation shows
  "responding…" with a blinking caret for up to 60 s.
- **The token counter is an estimate, and says so.** No harness reports usage *during* generation:
  pi and OpenCode both attach it to the finished message, by which point the row is gone. The count
  is derived from the accumulated output (4 chars/token) and rendered `~1.2k out`; `tokensEstimated`
  is cleared for good the moment a producer sends a real `tokens.output`. It is counted from a
  running character total, not from the buffers, which are tail-truncated at 32 KB.

Fidelity is not uniform, and the four harnesses with no streaming hook must render as **no live row
at all** — never an empty or stuck one:

| Harness | Mechanism | Live text | Live thinking | Live tokens |
|---|---|---|---|---|
| pi | `message_update` / `AssistantMessageEvent` | token-level | token-level, separate stream | estimated live counter; exact per-turn `usage` after |
| OpenCode | `message.part.updated` | token-level (cumulative → diffed) | `reasoning` parts | estimated live counter; exact post-turn |
| Claude Code | StatusLine relay, 300 ms debounce | ✗ | ✗ | post-turn counter |
| Codex | 5 hooks, no streaming | ✗ | ✗ | post-turn only |
| Cline | shell hooks | ✗ | ✗ | post-turn only |
| Mistral Vibe | 2 s log poll | ✗ | ✗ | post-turn only |

### Activity map

**Stations** (the kind of work a tool call is) are **derived at read time, never stored**:
`stationOf(toolName, toolInput)` is a pure function of recorded fields, so it covers all history, needs
no migration and no `SYNC_ENTITIES` entry, and improves without a backfill. It lives twice,
**byte-identical**: `packages/server/src/events/station.ts` and `packages/web/src/lib/station.ts`
(no imports, so the copies can match), held to one fixture both suites read
(`packages/server/src/events/station-fixture.json`); the web suite fails if the files differ. Shell
lines are scanned (quotes, heredocs, `$(…)`, redirections, wrappers, `bash -c`), never split on
operators: a quoted `|` or a heredoc body read as commands misfiled most of a real history. A new
harness tool name goes in the fixture with its harness. The **Guard** station is Layman's own
decisions (approval, denial, drift reminder/block), not a tool.
**Memory** is Claude Code's `~/.claude/projects/*/memory/` for everyone, plus `activity.memoryPaths`
and `activity.memoryServers` (config, deep-merged); `instructions_loaded` is memory *pushed* into the
context (`isPushedMemory`), counted apart from memory the model asked for. `eventStation()` is the
one place a recorded event gets its station.
`safeLabel()` (same file) is the names-only label: a name, never content (no command line, query,
prompt, search pattern or path beyond its last two parts); `hostOf()` is its URL rule. Add a case to
the fixture's `labels`/`hosts` with any change.
The **board** (`packages/web/src/lib/activity-board.ts`, pure) reduces one session's events to counts
per station, faults since the last prompt (the turn rule's duplicate-prompt window, from `lib/turns.ts`),
running calls, live subagents and the route. A call is counted once: the second event of a call recorded
in two (a hooks failure; Vibe's approved-then-completed, the only harness whose `tool_call_completed` is
a separate event) closes the open call with the same tool **and input**, never another: everywhere else
a completed event *is* the call, and letting it close a sibling hid running calls. A decision adds a
Guard entry beside the call. A call still open at the next prompt or the session's end is `unended`,
never a fault, and stays claimable, so a late result closes it without counting twice. Its input is the
whole recording (`?lean=1`, without outputs) joined with the live store and with `lateUpdates`
(`useSessionTimeline`), never the live store alone, which holds the WebSocket's last 100 events and what
arrived since; `lateUpdates` keeps the WebSocket's updates to events the store does not hold, or a
recorded call that finishes later would run on the board forever.
The map's geometry is pure (`lib/activity-map.ts`, as for Map and Topology): any number of stations on
an ellipse, the first at the top, labels outside the ring tested not to overlap a label or node for 2–16 stations at the least size; spokes worn by the log of the count (full at 2,047); route legs that curve between the
core and the ring (tests sample every leg of every pair and fail if one cuts the core or leaves the ring,
where the labels are); lanes for pulses that share a spoke.
The view (`components/activity/`, the **Activity** tab, `ViewMode` `'activity'`, `?view=activity`) only
draws: what it follows and shows (the session, the pulses in flight, a feed row's words) is pure in
`lib/activity-view.ts`. Its animation is in `components/activity/activity.css` (not `index.css`), scaled
by `--motion`, none under reduced motion or in print. The map's box never sizes itself from its content
(it is absolutely placed in its pane), or a growing feed beside it grows it without end; in print the
pane gets its own height (`activity.css`), and feed rows are not buttons, which print hides. Motion
honours Settings → Motion (`data-motion` on `<html>`) as well as the OS setting. A row clicked open
loads the session's full recording into `historicalEvents` first when the store lacks the event:
the board reads the lean one, which Investigation cannot show. `isSessionView` / `isExclusiveView`
(`sessionStore.ts`) list the views; a new one goes there. The map is the Activity tab's only: the
Dashboard has none (a small one per pane was tried and removed). The map reads its live events from one
split of the store by session (`bySession` in `useActivityBoard.ts`, cached per event list, because the
selector runs at every store change, not only when events arrive), and `useSessionTimeline` keeps the
last two lean recordings (each can be tens of MB) so switching back to a session does not download it
again; it refetches only when the recording is missing or the live slice no longer reaches back to it.
A gloved session's glove gates stand after the stations (`lib/activity-glove.ts`, pure), and its network calls
are drawn on them: each `BoardEntry` has `on`, the map station it is drawn at (its station, or a gate), set by
`BoardOptions.place` (`placeCalls`); counts, faults, the route, running calls and the fold are keyed by `on`.
A `network` call goes to the first gate its flows went through (Trace's join), else to the gate glove declared
for its tool (`WebFetch` → `web_fetch`), else stays on **Network, which is shown only while some call joined no
gate**. Only a `network` call moves (an install that downloads stays Shell's). Which gates: `fromSandbox` services
that are not the model's link. A service owns its own bytes first, then those of the gates it goes on through by
`next`. A `flags.hop` destination is counted once, at the next leg, and one reached by several gates counts at
each (the aggregate does not say how much each carried, so it is never split by a guess). Browser bytes wear
Browser. Gates of one name are one, and past `MAX_GATES` the quietest fold into "Other gates". A direct gate is red
only for `isUntunnelled` flows, never by its route alone.
They are read from Layman's `/api/net/sessions/:token/gates` (`useGloveMap`), never the network tabs' single
subscription, which they own. Params: `since` (ms; drops destinations last reached before it, so an earlier run
does not wear the map), `session` (a Layman session id: its calls joined to their flows by `sessionJoins`, built
from `trace.ts`'s `turnsOf`/`joinTurn`, which Trace also uses, plus the last `LOOSE_FLOW_MS` of flows no call
claimed), and `from`/`to` (a turn's span: destinations are then that span's flows, `trafficOf`, never the
glove-session totals). The response (`GatesView`) carries the exit's kind, place and health **without its
address**. A refused call's pulse is red; Tool egress (`egress`, SearXNG's fan-out) and unattributed flows are
hollow pulses. The **exit ring** is the map's frame, solid for a verified tunnel, dashed when unverified, red only
through `isUntunnelled` (`exitRing`). **This turn** (map header) draws one turn: the one of the feed row last
opened (`selectedEventId`), else the last; `mapTurn` and `turnSpan` are the same rule as the turn rule, and
an ended turn's gates are read once. Everything here is a read of Layman's own records: never a network call keyed
on flow data.

**Background tasks and model changes (round 4).** A call that asked to run in the background records
`data.backgroundTaskId` (`backgroundTaskIdOf`, parsed at ingest from the response's prose: `agentId:` /
`with ID:`), and the board keeps it running, across prompts, until its end arrives. That arrives as a
`UserPromptSubmit` whose text starts `<task-notification>` (observed, undocumented; `task-notification.ts`,
**byte-identical** in `packages/server/src/events/` and `packages/web/src/lib/`, a web test holds them). It
is the harness, not the person: it opens no turn (`isTaskNotification` in **both** turn-rule copies, which
must agree), adds no `you` entry on the board, and never reaches the drift monitor. History has no task id,
so an old background call finishes at once. `model_change` (`fromModel`, `toModel`) comes from
`PostModelSwitch` and from the Stop-time transcript reader (`transcriptModels`), once between them; it sets
the board's `model` and is not work. Steps are not events.

### Styx (Matrix views)

An optional extension (`styx.enabled`, off by default; user doc `docs/extensions/styx.md`). Off: no tabs, and
the whole `/api/styx/` prefix answers 404, checked per request because the setting changes at runtime. It
adds no table and syncs nothing: the feed is computed on request from Layman's own records.

```
packages/server/src/styx/matrix.ts      pure: rows from flows / glove totals / tool calls, merge, sort, cap
packages/server/src/styx/routes.ts      GET /api/styx/v1/matrix (the styx-os /v1/matrix shape, plus blocked, untunnelled) and the Gibson routes below
packages/server/src/styx/gibson.ts      pure: hosts / links / log rows (the styx-os /v1/hosts, /links, /flows shapes) from flows, glove totals, tool calls
packages/web/src/lib/matrix-feed.ts     the row type (mirror), the windows, the feed URL
packages/web/src/lib/matrix-rain.ts     pure, shared by every renderer: what falls, where, how fast, what is new
packages/web/src/lib/matrix-gpu.ts      pure, 3D only: glyph order, the two data textures' packing, the layers' transform, picking
packages/web/src/hooks/useMatrixFeed.ts  the poll
packages/web/src/components/matrix/     MatrixView (bar + the tab's renderer), MatrixCanvas2D, MatrixCanvas3D (+ matrix3d-gl, matrix3d-shaders), GodotFrame (both Godot tabs), StreamCard
packages/server/src/styx/godot.ts       the Godot tab's build: resolveGodotFile, godotBuildStatus, GODOT_CSP
packages/web/src/lib/matrix-godot.ts    pure: the frame's src, godotTabState (insecure / no build / motion off / run)
packages/server/src/styx/gibson.ts      pure: host / link / log rows from flows, glove totals and tool calls (the Gibson feed)
packages/web/src/lib/gibson-feed.ts     the row types (mirror), the feed URLs (`feedQuery` in matrix-feed.ts is the shared query rule)
packages/web/src/lib/gibson-city.ts     pure, the model every Gibson renderer shares: slots, placement, towers, routes, pages, menu, traffic
packages/web/src/lib/gibson-schemes.ts  the colour schemes: the only file besides themes.ts that may hold colour literals
packages/web/src/hooks/useGibsonFeed.ts  the polls: hosts and links together, and one tower's log
packages/web/src/lib/gibson-2d.ts       pure: the 2D projection (project / unproject), fitCam, zoomAt, draw order, silhouette, pickTower
packages/web/src/lib/open-network.ts    openNetwork(token, address): the Matrix cards and the Gibson panel both open Network through it
packages/web/src/components/gibson/    GibsonView (bar, pickers, owns the selection), GibsonCanvas2D (state + pointer), gibson2d-draw.ts (what is painted), GibsonPanel (the menu as HTML), GibsonHostList (the screen-reader list)
packages/web/src/hooks/useGibsonCity.ts  the city both renderers draw: placement, the fresh set, traffic, arrivals (reset with the session or window)
packages/web/src/lib/gibson-gpu.ts      pure, 3D only: matrices, the fly camera, ray picking, the tour, packTowers / packPages, cityKey, labelsOf
packages/web/src/components/gibson/    GibsonCanvas3D (state, camera, input, labels), gibson3d-gl.ts (createScene, the passes), gibson3d-shaders.ts (GLSL)
```

Rules of the feed that must not be changed casually:

- **A hop (`flags.hop`) is never a destination**, and a null-host aggregate (a service endpoint) is skipped:
  hop bytes are counted at the next leg (4d above). `blocked` counts the states in `REFUSED`, exported from
  `netobs/trace.ts` and shared with Trace, never a second list. `untunnelled` is
  `scope === 'direct' && !flags.vpn`, the web's `isUntunnelled`; `flags.vpn` is already set on what `NetStore`
  returns (`withVpn`), so the feed adds no VPN rule of its own.
- **Sorted by `count` descending, then `address` ascending, and cut at 256 after sorting** (`mergeRows`, the one
  place that does it).
- **A standard session's address takes its URL's port, or its scheme's (443, 80)** (`TraceCall.targets[].scheme`,
  read only by Styx; the Trace join ignores it), so a row says whether HTTP or HTTPS was used. A call counts
  once per address.
- **The route is polled every 2 s per open tab, so it must stay cheap.** A gloved answer is `NetStore`
  (memory). A standard session's is the in-memory `EventStore` (`memory()`, with `since`, the time from which
  memory holds all of the session's events: server start, or the oldest held once the ring is full); only a
  window reaching before `since`, or the whole record, reads the session's recording, cached 30 s **by session
  alone** (`since` moves once the ring is full, so keying on it would read the recording at every poll), and
  merged with memory, which wins by event id. What is new always comes from memory, so the cache never delays a
  new host. Never call `turnStore.eventsFor` per poll.
- **No network call keyed on what it shows, no lookup of a host**: the server's no-network test covers `styx/`
  (in `netobs/index.test.ts`) and the web one `components/matrix/`, `lib/matrix-*` and `hooks/useMatrix*` (and, for Gibson, `components/gibson/`, `lib/gibson-*` and `hooks/useGibson*`).
- A host reached now must fall within about two seconds: the 2 s poll, plus a refetch 150 ms after an event for
  the session reaches the page (`useLiveEventCount`). The hook never runs two requests at once.

The Gibson feed (`GET /api/styx/v1/hosts`, `/links`, `/flows`, `styx/gibson.ts`, user doc `docs/extensions/styx.md` →
"The Gibson feed"; the row types are mirrored by hand in `packages/web/src/lib/gibson-feed.ts`) follows the same rules,
and they are not to be redone per route: **all four routes choose their data in one `select()`** in `routes.ts`
(validation, 400/404, the 15-minute default, which sources), so a rule changed for one is changed for all; a hop and a
null-host flow are skipped; `REFUSED` is the matrix's; a poll answers from memory (`NetStore`, `standardCalls`), and
**links and the log always come from `flowsBetween` (also for the whole record: glove's totals do not say which client
reached a host)**, so they reach back only as far as memory does. Ages are seconds to the server's now, never
timestamps, because a viewer's clock and a Pi's rarely agree.

The Gibson web side. **Placement is remembered, and `place` is the only thing that changes it** (`gibson-city.ts`):
a tower that stays in the answer never moves, so a refresh adds and removes and never reshuffles; the component holds
the last `Placement` in a ref and resets it with the session or window. Everything else in the city model is a pure
function of the answer, shared by Gibson 2D now and 3D later, so a rule (size, tone, route, a page's lines) is changed
there and nowhere else. A car's direction comes from `hash01` of the link and its number, never a random call, so a
still frame repeats. **`gibson-schemes.ts` holds the one set of colour literals outside `themes.ts`** (the four film
schemes are fixed looks that must not follow the theme; `theme-literals.test.ts` lists it in `ALLOWED`); State reads
theme tokens through a function handed in, so it follows the theme and the file never touches the DOM. The Gibson
views are a second tab group beside the Matrix's, behind the same `styx.enabled`.

Gibson 2D (`GibsonCanvas2D.tsx`, `gibson2d-draw.ts`, `GibsonPanel.tsx`). **The city canvas is never redrawn per
frame**: it is redrawn when the city, the camera, the size, the scheme or theme, the selection or the selected
tower's log changed, and at a 100 ms beat only while a tower is rising, fresh or brightening from a car's arrival
(the clocks that have no data); the traffic canvas above it is the only thing drawn every frame, and only while
motion is full. The projection, the camera and the picking are pure (`lib/gibson-2d.ts`, tested); the draw file
decides only how it looks and holds no colour literal (everything is the `Palette`). The component keeps, in
refs and reset with the session or window, the `Placement`, the set of hosts known (`null` until the first
answer, so nothing is fresh on the first draw), when each fresh host appeared, and the `Traffic`; the camera is
fitted once to the first city and to a resize, and after that only the user's (a city that grew must not move
the picture), until the session or window changes or **Fit** is pressed. A face's text appears only where a cell
is at least 3 px high (so at the default fit a face is plain glass; zooming in brings the text),
except Night, whose lit windows stand in for it at any zoom. State's text on a light board is the glass toward
black, because white on pale glass vanishes. **The panel is the accessible form of the scene's menu**: it is HTML in
theme tokens in every scheme (never the picture's colours), a listbox with Up and Down, and the canvas has a
hidden list of the hosts and their state in words. The selection lives in `GibsonView` and is cleared when the
session or window changes or the host leaves the answer; the log is polled only for the selected tower. The pointer's
hover test must not read the `hover` state to decide whether to clear it (two moves can arrive before a render and
the stale value left the card behind).

Gibson 3D (`GibsonCanvas3D.tsx`, `gibson3d-gl.ts`, `gibson3d-shaders.ts`, `lib/gibson-gpu.ts`). **`gibson-city.ts` is shared by both renderers and
the drawing must never fork its rules** (the city, traffic and pages come from `useGibsonCity` in both). Raw WebGL2, the house
style of `MatrixCanvas3D`: **no colour literal in GLSL** (every colour is a uniform or instance attribute from the `Palette`;
`gibson3d-shaders.test.ts` fails on a `vec3` of numbers beyond 0 and 1), **`createScene` creates every GL object** so a lost context
is rebuilt by one call, a framebuffer's texture is upside down against `vUv` (post passes read it through `tuv()`), shader times
are seconds since the renderer was made. **The instance buffer and the page texture are rewritten only when `cityKey` or
the page text changes**, never per frame or per beat; a frame uploads the camera, the clock, the arrivals (up to 16 pairs of tower
index and start time) and the cars. A tower is 16 floats (`packTowers`: x, z, side, height | glass, brightness | text, page |
cap, flags, page rows, riseAt); a tower's rise and an open link's pulse and an arrival's glow come from the clock in the shader.
The page texture is one R8 texture of 16 x 16 pages of 24 x 64 glyph indices (384 x 1024), a tower's page repeated down its faces
(`row % rows`). **The tower pass is additive** (`ONE, ONE`, depth tested, not written, no culling) **except on a light board**
(`palette.light`), where it covers with alpha, writes depth and culls back faces and the glow is skipped. Face glyphs are sampled
with `textureGrad` from the continuous cell coordinate's derivatives taken before any floor or branch; beyond 40-70 units they fade
into bars, and into the row's average under a few pixels a row, so nothing shimmers. Traces and decoration are dimmed by how much
narrower than a pixel they are, or they pile into a white band at the horizon. The fly keys (`W A S D Q E`, arrows) stop propagation
only while the canvas has focus, because the header's shortcuts listen on the window. Labels are a pool of DOM elements moved
imperatively each frame, never React state. The camera's motions other than the user's (a fly-to, the idle tour) are in a
ref and end on any input; with motion not full there is no loop, a selection jumps, and the board shows dashed routes. A wheel is
normalised by `deltaMode` (Firefox reports lines).

The renderers. `matrix-rain.ts` is pure and shared (the 3D renderer uses it too): a stream's head is at row
`(now - startAt) x speed`, so a refresh of the data never restarts a stream and a redraw puts it back. A new
address (not in `known`) starts at once, `fresh`, drawn in `--accent-hot` for that one fall; `known` is null
until the first answer for a session and window, or the whole screen would flash. `MatrixCanvas2D` draws on a
fixed 50 ms step: fade the canvas a little (the trails), draw only each stream's new head cell. Its cost is by
columns, not cells; if it ever draws every cell, fix that rather than slowing the step. Colours are read with
`readToken` and redrawn on `useThemeVersion`; with motion not full it draws one still frame.

`MatrixCanvas3D` is raw WebGL2: one full-screen triangle, the picture computed in the fragment shader from two
textures, a column texture (`RGBA32F`: start, rows/s, length, tone + 4 x fresh + weight / 2) and a text texture
(`R8` glyph indices) that are **rewritten only when `planStreams` changes the set of streams** (`streamsKey`),
never per frame: a stream's head is computed in the shader from time, so a frame is a few uniforms. Times are
seconds since the renderer was made (a float32 cannot hold `Date.now()`). `layerCell` (`matrix-gpu.ts`) and the
shader's layer transform (`matrix3d-shaders.ts`) are **one rule in two copies**: change both or neither
(`matrix-gpu.test.ts` holds the TS one to hand-computed cells, and the per-layer grid, `gridOf`, is computed in
TS and passed as a uniform so the two cannot disagree on a rounding). The atlas is sampled with `textureGrad`
from the cell coordinate's derivatives taken before any branch, or a glyph takes its mip level from a
neighbour. A light background draws by cover (`uLight`) instead of adding. **No colour literal in GLSL**: every
colour is a theme token read with `readToken`, parsed by `rgbOf` and passed as a uniform; only `vec3(0.0)` and
`vec3(1.0)` appear. Creation is one function (`createScene`), so a lost context is rebuilt by one call.
Depth: four layers (`LAYER_SPECS`), data on the near two. `assignLayers` puts a fresh row near, keeps a falling
stream on its plane (a refresh must not move it), and splits the rest by reach; `planStreams` runs once per data
plane with `visibleRowsFor(layer)`, because a slow plane's streams last longer than `planStreams` thinks. After the
scene, `createScene` runs bright pass, two blurs (half size) and a composite with the vignette; a light
background skips the glow. **A framebuffer's texture is upside down against `vUv`** (clip space's bottom is row 0):
every post pass reads it through `tuv()`, and forgetting that mirrors the whole picture.

**The Matrix (Godot) and Gibson (Godot) tabs** run a web export of styx-godot that the user makes (`make styx-godot-build`) in an
iframe (one build, one component, `GodotFrame`; the view is chosen by `viz`, and the Matrix's address is unchanged); **the build is never committed or shipped** (styx-godot's shaders are partly CC BY-NC-SA; Layman is MIT),
and Layman serves a folder (`styx.godotDir`, default `<data dir>/styx/godot`, the only place a Docker Layman
sees; a configured one is read, never created) under `/styx/godot/`. Rules: **the CSP is the enforcement of "every
request goes to Layman"**: `connect-src 'self'` and `default-src 'self'` must not be loosened (loosen only the
one directive a start-up failure names, and say why in `godot.ts`); **`resolveGodotFile` is the only path from a
URL to a file**; the SPA fallback in `server.ts` excludes `/styx/`, or a missing `index.wasm` would be answered
with Layman's HTML and a 200; files carry `Last-Modified` (304) because the `.wasm` is 35 MB. The web decides
what the tab shows in `godotTabState` (a non-secure page cannot start Godot's shell, so it says so and offers
2D/3D; Reduced/Off motion does not start the engine without **Run anyway**) and the frame is removed on leaving
the tab (never kept alive hidden). The engine takes focus when it *starts*, seconds after the frame's `load`,
which silences Layman's shortcuts: `MatrixGodot` hands focus back until the pointer enters the frame.

A build from before styx-godot knew Gibson ignores `viz` and shows the Matrix without saying so, which is why the Gibson tab
asks the page `window.styxViews` (same origin, polled after `load`, `godotViewState`, 15 s) and notes a build without the view.
Changing the Gibson scheme restarts the engine: the build reads it at start-up only.

**Licence: neither renderer may be derived from styx-godot's shaders.** Two of them (the background and 3D
rain) are Shadertoy ports under CC BY-NC-SA 3.0; Layman is MIT. They are not to be copied, ported or consulted
for the 2D and 3D renderers.

### Knowledge (Silica)

An optional extension (`silica.enabled`, off by default): a **knowledge store** made from Layman's
records, in the Open Knowledge Format (OKF), which [Silica](https://github.com/castellotti/silica)
checks fact by fact against its source. Layman reaches Silica only as a service (`silica mcp --http`
at `silica.url`); it never imports Silica's packages or runs its command.

```
packages/server/src/knowledge/render.ts       pure: a session's record → the exact text of its snapshot, concepts and indexes
packages/server/src/knowledge/folder.ts       pure: folderOf (a cwd → `~/a/b`), folderNames; byte-identical in packages/web/src/lib/knowledge-folder.ts
packages/server/src/knowledge/source.ts       reads recorded_sessions (+ origin host) and a session's turns by the turn rule
packages/server/src/knowledge/store-files.ts  the folder: manifest, ensureInside, atomic writes, a session's file list
packages/server/src/knowledge/generator.ts    Generate / Update / Remove / status, one at a time, with progress
packages/server/src/knowledge/silica.test.ts  the store checked by Silica itself (check-store, verify --all)
packages/server/src/knowledge/routes.ts       /api/knowledge/status, /store/{generate,update,remove}; knowledge:store frames
packages/server/src/knowledge/silica-client.ts the service: bare JSON-RPC over fetch (JSON or SSE replies), probe; the only fetch here
packages/server/src/knowledge/silica-types.ts  what Layman reads of Silica's answers, copied from Silica's model.ts
packages/server/src/knowledge/scope.ts        pure: a scope → `within` prefixes (turns and sessions apart), counts
packages/server/src/knowledge/prepare.ts      a query's first step: snapshots of behind sessions, new turns added, no concept rewritten
packages/server/src/knowledge/apply.ts        a query's repair step: Silica's corrected files, written only after strict checks
packages/server/src/knowledge/prompts.ts      pure: the plan and answer prompts, lenient plan parsing, the 6,000/60,000 cut, citations, Thorough's batches
packages/server/src/knowledge/pipeline.ts     runQuery: prepare, plan, lookup, repair, answer, each step reported as it runs (Thorough: per session, then parts)
packages/server/src/knowledge/pipeline.silica.test.ts   the pipeline against the real service (a stale concept found and corrected)
packages/server/src/knowledge/queries.ts      kept questions: the knowledge_queries table (migration 8), at most 500, local only
packages/server/src/knowledge/notes.ts        notes: the knowledge_notes table (migration 10), at most 500, local only, noteExpires; rendered by render.ts
packages/server/src/knowledge/activity.ts     Activity: the kept questions and the sessions' Silica calls (extensionOf), merged newest first
packages/server/src/events/extension.ts       extensionOf: which extension a tool call is (Silica), byte-identical in packages/web/src/lib/
packages/web/src/lib/knowledge-types.ts        the scope, facts, steps and kept question (mirror of the server's)
packages/web/src/lib/knowledge-format.ts       the status types (mirror), harness labels, the state line; KNOWLEDGE_LEGEND, verdictState, stepRows
packages/web/src/lib/knowledge-scope.ts        pure: scopeOf (the store's selection → the scope sent), the scope and a range in words
packages/web/src/lib/knowledge-chooser.ts      pure: the Sessions chooser's rows shown, Select all, what Use these applies, folderTree / underFolder
packages/web/src/lib/knowledge-cite.ts         pure: an answer's [n] → links to its sources (never inside code), a fact's address, Copy's text
packages/web/src/lib/knowledge-activity.ts     pure: an Activity row in words (actor, action, what, result)
packages/web/src/hooks/useKnowledgeStatus.ts   the status, refetched when an operation ends; the frames' own small store
packages/web/src/hooks/useKnowledge.ts         the scope's counts (debounced), a question by id or prefix, ask, the kept questions
packages/web/src/stores/knowledgeStore.ts      the questions by id, fed by knowledge:query frames; an older frame never replaces a newer state
packages/web/src/components/knowledge/         KnowledgeView (states, the question), ScopeBar, SessionChooser (+ FolderField), AnswerPane, ChecksPane, HistoryPopover, kui
packages/web/src/components/controls/settings/SilicaSection.tsx   Settings → Extensions → Silica
```

The **Knowledge tab** (`ViewMode` `'knowledge'`, `K`, listed last while `silica.enabled`,
`knowledgeTabVisible`; user doc `docs/extensions/silica.md` → "The Knowledge tab"). Rules:

- **The selection lives in `sessionStore`, the questions in `knowledgeStore`.** The question shown
  (`knowledgeQueryId`), the sessions chosen (`knowledgeSessions`, null for all), the tab's range
  (`knowledgeRange`, never `netRange`, or a range chosen here would move the network tabs) and the two
  switches are store state, so leaving the tab keeps them; the address names only the question or the range. Questions take a
  frame per step, so they have their own store (as `netStore`), and `isNewer` keeps a frame that arrives
  late from replacing a later state (ended beats running, then finished steps).
- **The tab owns its scope** (`scopeOf` reads `knowledgeSessions` and nothing else: null is all
  sessions, the default). It used to follow the header's session, so a question was asked of one
  session (often the newest live one, chosen by a default) while the Sessions button said nothing about
  it and the person believed they were asking all of them. So Knowledge is **not a session view**
  (`SESSION_VIEW_MODES`): `setActiveSession` and `pickGlove` leave `knowledgeSessions` alone, the
  chooser never calls them, the header may auto-select while the tab is shown, and the address never
  names the header's session. The tab is addressed `/?view=knowledge` (plus its range); an old
  `/s/<id>?view=knowledge` arrives as `knowledgeSessions: [id]` (resolved first, so a prefix works and a bad
  id says so) and is replaced, not pushed, by the tab's address (`entityKey`); an old `?glove=` on the tab
  becomes that glove's Layman session when it has one. The chooser applies only rows **ticked and shown**
  (`applied`, `lib/knowledge-chooser.ts`): a ticked row hidden by the search used to be asked about unseen.
  **In folder** filters by the store's own folder rule (`folderOf`, `knowledge/folder.ts`, **byte-identical** in
  `lib/knowledge-folder.ts`, a web test failing if they differ, import-free like `station.ts`), so the folders the
  chooser offers are the ones a question names; `underFolder` matches whole segments. A folder only chooses
  sessions: the scope stays ids (or null) and a kept question records them. Its suggestions float over the rows
  and open on a click, typing or ↓, never on focus: inline, closing them on blur moved Select all from under the
  pointer between press and click.
  Every recorded session ticked is sent as null, never as ids (Silica limits `within` to 2,000 prefixes). The sessions and the switches are never in the address (arriving at
  `/?view=knowledge`, Back included, keeps them), and a kept question's scope is in its record. A scope's `to` is **exclusive** on the
  server (`inRange`, `prepare.ts`): the Calendar ends a day at the next midnight.
- **Print**: the scope bar is not printed (the answer states its scope in words); the panes are
  `data-print-stream`, so the print rules un-clip them; a citation and a source's heading are content,
  so they are `asButton` elements, never `<button>`, which print hides.
- **`KNOWLEDGE_LEGEND` is the only place a fact's state gets its word, glyph, token and sentence**, and
  `verdictState` the only mapping from Silica's verdict (Updated only for a correction Layman wrote:
  `repaired`). Every chip carries its word as text.
- **A step that did not run says why** (`stepRows`): the server reports only the steps that ran.
- `[n]` becomes a link only through `linkCitations` (`#cite-<n>`, read back by `citeOf` in the markdown
  renderer's `a`), never inside code, and only for a number that names a fact.
- The range picker takes `calendarOnly` (no glove session: its runs and Timeline are a glove's) and
  `allLabel`; the network tabs pass neither and are unchanged. Its tooltips need `NetTipHost`, which the
  tab mounts.
- Nothing polls: the status is read on mount, on window focus, when a store operation or a question ends,
  and on the refresh button (which probes again); the scope's counts 300 ms after the scope changes.
- **Two Silicas, told apart by construction** (Activity, `knowledgeActivity`, not in the address). The
  tab's own questions never pass through a harness or `EventStore`, so they are only ever `knowledge_queries`
  rows (actor Layman); a session's Silica is its recorded tool calls, recognised at read time by
  `extensionOf(toolName, toolInput)` (`events/extension.ts`, **byte-identical** in `packages/web/src/lib/`,
  one fixture `events/extension-fixture.json` read by both suites, the web one failing if the files differ:
  `station.ts`'s arrangement). Unlike `station.ts` it has one import, `./station.js`, the same line in both
  packages, so the shell scanner is not written twice. An MCP name is structural (`mcp__plugin_silica_<server>__silica_*`,
  `mcp__silica__silica_*`, Vibe's and OpenCode's `silica_silica_*`, Cline's `McpTool`; a `silica` server's other tools
  are not Silica); a bare name only for Silica's four tools; a shell line is a reading (`silica`, `npx silica`, `node …/silica.mjs`, after wrappers). A new
  extension or tool name is a fixture row. The route selects candidates in SQL (every type a call ends as, since a decision
  rewrites it, but not `tool_call_delegated`, which is recorded again on completion; `instr(lower(data_json), 'silica')`,
  case-blind like `nameOf`; session and time first) and confirms each with `extensionOf`, stopping at the limit; only the
  name and input leave SQLite. A call's result is its event's state; nothing is parsed from its output, and
  its subject is its arguments only. The plugin's own hook lookups are not recorded and the view says so.
  `ExtensionChip` puts a **Silica** chip on a Logs row and an Activity feed row only while `silica.enabled`.
- **Silica inside a session is documented, never installed** (Settings → Silica → "Inside your sessions",
  `lib/knowledge-setup.ts`): Silica's own steps with Layman's paths, from the status's `inSession`, which is
  absolute (`toHostPath`), not `~/…`: Pi's settings read a relative path from `~/.pi/agent` and expand no `~`.
  A glove sandbox gets the store only by a glove mount, which is glove's to make.

**Off means off**: with `silica.enabled` false there is no tab and every `/api/knowledge/` route answers
404, checked per request (as Styx does). Generate and Update answer 202 and report through
`knowledge:store` frames (at most every 250 ms, then one with the result or error; one after Remove too);
a second operation gets 409, and a folder the operation would refuse gets 400 before anything starts
(`preflight`). The only outbound calls the knowledge code may make are to `silica.url` and, through the
analysis engine, the configured model (none exists yet); the no-network tests cover `knowledge/` on the
server and `lib/knowledge-*`, `hooks/useKnowledge*` and `components/knowledge/` on the web. Settings opens
at a section through `openSettings(key)` (`sessionStore.settingsSection`), so any view can send the user to
one (the Silica section's link to Models).

The store lives in `silica.storeDir`, default `<data dir>/silica/store` (`silicaStoreDir` in
`config/paths.ts`), beside `silica.config.yaml`, the deployment file Layman writes for the service.
Rules that must not be relaxed casually:

- **Layman's database is the source of truth.** The store is derived, removable and rebuildable;
  nothing is ever read from it back into Layman's records, and the generator never writes SQLite
  or touches `EventStore`. Every fact's source is a JSON **snapshot** of its session inside the
  store (`snapshots/<sid>.json`), because Silica's fetcher refuses http and non-public hosts.
- **The store is a pure function of the records and the settings** (`render.ts`, no clock, no
  disk), so Generate, Remove, Generate gives the same bytes. Only `.layman/manifest.json` holds
  times. A turn concept's body is its snapshot's `text` byte for byte.
- **Update renders every session in scope and writes only the files whose bytes differ.** That is
  what restores a file Silica corrected (Silica adds a `verified` entry) and what lets "nothing
  changed" write nothing. "Behind" (status, and in a later round query time) is the cheap
  comparison: `last_seen` **and** the recorded event count per session against the manifest,
  because `last_seen` is not moved by every event, plus the session's name and origin host name
  (a rename moves neither) and the address base (`publicUrl`), which every concept holds.
- **A change to what `render.ts` writes for an unchanged record raises `RENDER_FORMAT`.** The manifest
  records it (`format`, absent = 1) and a store in another format counts every session as behind
  (`outdated`, in the status and the scope info, beside the `baseUrl` rule): no record moved, so
  without it Update would be asked for by nothing and the old files would stay. A question's prepare
  does not count the format (it would re-render up to 200 sessions at every question, which stay
  pending until Update) and keeps the manifest's `format`, so the status still asks for Update.
- **A session's folder is `folderOf(cwd)`** (`render.ts`, pure, by the path's shape): relative to the
  recording host's home (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, any case, not
  `/Users/Shared`, become `~`, the PII filter's rule; so does `~ Lee/…`, what that filter leaves of a
  name with a space, and `~name`), separators `/` (a UNC path keeps its `//`), the home folder itself empty; `project` is its last part. It is the
  session fact `folder` and, by `sessionTags` (its names but `~` and a drive, the last 8, after harness,
  project and host, no repeats), tags on the session and every turn concept, because Silica weighs tags
  twice the text and a question names folders. Never put a home folder's absolute path in the store. A
  gloved session's is `/work` as recorded: the host folder is only in glove's registry, not a record.
- **Only Layman writes the store, and only inside it**: every write and delete goes through
  `ensureInside` (resolve + realpath containment) and is atomic (temp file, rename). Generate
  refuses a folder that is neither empty nor a Layman store (no `.layman/manifest.json`) and writes
  into a sibling temp folder renamed into place (over an old store, the old one is moved aside and
  moved back if the swap fails); Remove deletes only a folder with a manifest. A store folder that
  is `silica/` itself, holds it, or lies in Silica's `state/` is refused outright, since the swap
  and Remove would take Silica's files with it. Every operation works on the folder's real path,
  so a linked store is replaced where it is and the link survives. Deleting a store (Remove, and the
  old one after Generate's swap) is the asynchronous `rm`: a real store is ~18,000 files, and `rmSync`
  stalled the server, hooks included, for a second; `busy` covers Remove so nothing starts meanwhile.
- **File names** (`safeName`): an id is used as is only when it is lower case `[a-z0-9._-]`, does
  not start with `.` and is not `index`; anything else gets `_` for odd characters and a hash
  suffix. Capitals count as odd because macOS and Windows disks ignore case (OpenCode's ids are
  mixed case), and two ids that differ only in case must not share a file.
- **The deployment file names `state: state`**: without it Silica keeps its state in its default
  folder whatever `SILICA_STATE_DIR` says. The store path in it is relative when the store is
  inside `<data dir>/silica`, so the file works for a host service and a containerized Layman alike, and
  otherwise the host's path (`toHostPath`): a host Silica, or Pi inside a session, reads the file, and a
  container's `/root/…` means nothing there.
- The generator reads turns with `extractTurns` directly, not `TurnStore.listTurns`, whose memo
  would keep every session's turns after a full Generate. It yields (`setImmediate`) between
  sessions so hooks are not stalled.
- Silica's fact ids are `[a-z0-9-]+`: the session field `last_active` is the fact `last-active`.
  Silica warns of a repeated heading in any concept (it matters only to a section locus, which no
  Layman fact uses); recorded answers repeat headings, so that one warning is expected.
- **A question never rewrites an existing concept** (`prepare.ts`): it rewrites the snapshots of the
  sessions in scope that are behind and adds new turns (at most 200 sessions, newest first), because
  finding a concept that no longer matches its source is Silica's work and what the tab shows. The
  only concept writes a question makes are Silica's own corrections (`apply.ts`: an existing concept
  file inside the store, through `ensureInside`, under 2 MB, starting with frontmatter; branch and pull
  request steps ignored). Both run through `KnowledgeGenerator.prepare` / `repair`, one query at a time
  and never during Generate, Update or Remove (`busy` covers them). A session a question refreshed is
  marked `pending` in the manifest (its old concepts stay), so the status still counts it as behind
  until Update; prepare uses the manifest's settings, not the current ones, so a settings change
  takes effect at Update only. Silica writes recipe paths from the git repository's root when the
  store folder is inside a work tree (`git rev-parse --show-prefix`), so `apply.ts` strips that
  prefix (`gitPrefix`, found by looking for `.git` above the store, without running git).
- **The session concepts get their own lookup** (`SESSION_FACTS`, 3), after the turns': their six small
  field facts outrank turns whenever a session's name matches the question (title terms weigh three
  times), and on a real store filled all 8 slots. A lookup is never sent with an empty `within` (that
  is the whole store), and a service without `within` is refused (`TOO_OLD`), never searched unconfined.
  Lookups run one at a time (Silica locks its state files); a query checks `within` with `tools/list`
  (10 ms), never `silica_status`, which runs a store check (2 s on a real store). The same list says
  whether `silica_lookup` takes `queries` (`takesQueries`): then each prefix group (turns, sessions) is
  one `lookupMany` call with every search, else one call per search. Both must give the same facts in the
  same order, which holds because Silica merges `queries` round-robin by rank with the first key winning,
  `mergeFacts`'s rule, and ranks facts without a value among them (returned as gaps), which Layman's store
  never holds: every fact it renders has a value. `pipeline.test.ts` holds the two paths to each other
  with a fake that merges by Silica's rule, and `pipeline.silica.test.ts` against the real service when
  its checkout takes `queries`. `lookupCalls` in the trace counts the calls (not shown). Two things do
  change with `queries`, by design: the searches share one call's deadline (Silica's 20 s, set in the
  deployment file), so on a slow store a fact may come back unverified for time where its own call would
  have checked it; and the kept `coverage` (not shown) is Silica's over every search, not the question's alone.
- **The service must run with `--max-output`** (`MAX_OUTPUT`, in the start command and the deployment
  file's comment): Silica's default 32,000 characters dropped every fact of a lookup whose first turn was
  long. A cut (`truncated.omitted.facts`) is reported in the lookup step.
- **A kept question is an exchange in a thread** (migration 9: `thread_id`, `parent_id`, `reanswer_of`,
  `model_choice`; old rows are threads of one). A follow-up (`POST /queries` with `parent`) gets the
  exchanges its parent closes (`QueryStore.chain`, the last 6, answers cut at 2,000) in the plan and answer
  prompts (`historyBlock`, `planMessage`, `HISTORY_RULE`: earlier answers are never cited, and the latest
  question's correction wins), and its parent's cited facts in its own scope (at most 4, `MAX_CARRIED`, and
  never more than `silica.facts`) checked again with `silica_verify { keys }` and placed in the last turn
  slots, so the limit holds (one the new lookups found again keeps its place and is not checked twice):
  Silica's answer has no value, so the value is the parent's and only the verdict is new. A re-answer is
  refused (409) without a model, and `/threads/:id` takes a thread's own id, which outlives its first exchange. **A re-answer runs the answer step alone**
  (`runReanswer`) on the source's facts with their verdicts and check times as they were, and calls no
  Silica tool: the answers stay comparable and nothing is checked twice. A thread holds at most 20
  exchanges; a deleted parent makes its child a thread's first for history.
- **The tab shows the conversation** (`AnswerPane`, `useKnowledgeThread`): `knowledgeQueryId` is the selected
  exchange, its thread read once from `/threads/:id` and joined by `threadId` with what `knowledgeStore` holds, so
  a follow-up appears from its frames without a read; the Checks pane shows the selected exchange's facts. Selecting
  another exchange of the thread replaces the address and a new exchange (a follow-up, a re-answer: running when
  shown) pushes: `selectsInThread`, handed to `historyModeFor` by the outbound sync. Citations are per exchange
  (`#cite-<exchange>-<n>`, `citeExchange`), or two answers' `[1]` would be one link. A follow-up is asked with the
  scope bar's scope at that moment, never its parent's; the top field always starts a new thread. `stepRows` says a
  re-answer's other steps were reused, never "not run". History is one row per thread; its mark and Delete read
  `lastStatus` (the latest exchange's), since a summary's `status` is the first's.
- **Notes are records, not store files** (`knowledge_notes`, migration 10, `knowledge/notes.ts`): what the person
  taught the tab, kept in the database because the store is derived (Generate replaces it, Remove deletes it,
  Update overwrites what differs), so a fact living only there would be lost and one written into a session's
  concept overwritten. Local only, like kept questions (no trigger, no `SYNC_ENTITIES` entry): a note says what
  one person believes. Its text goes through `filterText`; at most 500, and a 501st is refused, never an old
  one dropped. It lasts `silica.noteDays` from its last save (`noteExpires`; Renew is a save). Saving one never
  writes the store (one store operation at a time stays simple). Every change sends every note as one
  `knowledge:notes` frame (`useKnowledgeNotes` on the web), and so does a Settings change to `noteDays` (the
  function `registerKnowledgeRoutes` returns), since `expiresAt` is computed when sent. The length limit is
  the kept text's, after `filterText`. A deleted or trimmed question's notes keep their text and lose the link
  (`unlinkGone`, after every path that deletes questions), never point at a missing `/k/<id>`.
  **In the store** (`renderNote` / `renderNotes`, pure, in `render.ts`): `notes/<safeName(id)>.md`, type `Note`, one
  fact `note` at `{ body: true }` in **attested** mode with an `{ kind: attested }` recipe (Silica serves an attested
  fact with no source as unverified) and an OKF `sources` entry for it (Silica warns of a recipe without one: the
  conversation's `/k/<id>`, or the base URL for a Settings note); `by` is the fixed `human:layman-user`, `at` and
  `expires` whole-second ISO. The store's policy needs no change (`allowAttestedSubmissions` is for submissions).
  Notes are rendered whole with the root (`storeRoot(entries, notes)`), so Generate and Update always write them,
  Update removes deleted ones by the manifest's `notes` (id → a hash of the file written), and the
  question's prepare step syncs them whatever the scope (a note file is always rewritten there, unlike a session
  concept). A store without notes is byte for byte what it was before them, so `RENDER_FORMAT` did not move.
  Notes behind (`notesBehind`: added, deleted, or whose file would now differ) are counted apart from sessions
  in the status, since the next question writes them. Compare the rendered file, never the save time: `noteDays`,
  the base URL and an unlinked conversation all change a note's file without a save, and the prepare step does
  not move `manifest.baseUrl` (sessions leave that to Update), so comparing it left notes behind for good.
  **In a question** (`pipeline.ts`): one `silica_lookup` with `within: ['notes/']` (`NOTES_WITHIN`, at most
  `NOTE_FACTS`, 3) with the question, **before the plan and never confined to the scope's sessions** (a note is the
  person's standing word), and only when the manifest holds notes and the scope has turns (no turns, no lookup); a failure leaves the question without them and the
  lookup step says so. The notes go to the plan (`planMessage`'s third argument, to choose search words) and to the
  answer **first**, numbered and citable, marked `NOTE (the person's own word, not checked against a record)`,
  never `NOT VERIFIED`. They are not counted in `silica.facts` nor among the lookup step's facts or verified. A
  note fact is `kind: 'note'` and carries `note` (`FactNote`: id, `expiresAt`, `queryId`), read from the notes
  table by `PipelineDeps.noteOf`, never parsed from the store. On the web Silica's `attested` is **Your note** and
  a note fact otherwise is **Note expired** (`verdictState`, the legend's two rows); a note's source row shows its
  end date and opens its conversation (`factRoute`), and leaves out Silica's own sentence, which repeats it.
  **A proposed note** is the answer's last `<note>…</note>` block (`NOTE_RULE` in `ANSWER_SYSTEM`; `parseNote`,
  lenient: any case, the last of several, an unclosed one at the end, cut at 1,000), taken off the answer and kept
  as `proposedNote` in the trace, **never saved by Layman**: only the person's click (Remember, which posts the
  note with the exchange's id, or Dismiss, `PUT /queries/:id/note`) settles it, as `noteState`, once. A citation is
  read from the answer without the block. `isNewer` counts a settled note as progress, or a read from before the
  click brings the card back. A re-answer drops its proposal (the source's card settles it; another would save it
  twice), and a follow-up never carries a note fact (it is looked up again, and counted in `MAX_CARRIED` it took a
  turn's place). Note expired is only Silica's `expired` (or no problem); another problem says itself, since
  renewing would not mend it. Activity keeps each fact's `kind` so its counts read a note as Checks does.
- **Thorough** (`scope.thorough`, the scope bar's switch, `knowledgeThorough` in `sessionStore`, not in the address,
  kept in the question's scope; absent is false) exists because an ordinary question is answered from the best ~11
  facts across the whole scope, which cannot answer "every machine and what runs on it". It reads each session in
  turn (`sessionsInScope`, newest first by its latest turn in scope; its count is `withinFor`'s `sessionCount`):
  `THOROUGH_PER_SESSION` (3) turn facts `within` that session's own prefixes (`withinFor` with that one session),
  then its session fact (limit 1) only when those found any, through the same `searcher` as the ordinary lookup (so
  `queries` applies), at most `MAX_THOROUGH_FACTS` (200, the notes included; a follow-up's carried facts keep their
  places before the loop, so none is checked only to be cut). Reaching it before the last session is said in the
  lookup line (`N sessions not read`), never silent: the cap allows 100 sessions and each can bring 4 facts. **The cap** is `silica.thoroughSessions`
  (5–100, 40): `thoroughRefusal` is one rule in three places with the same words, the route (400 before anything
  runs, from `scopeInfo`), the pipeline (after prepare, which may add sessions) and the web's ask box (its own copy in
  `lib/knowledge-scope.ts`, from the scope's counts and the config); change all three. **The answer is batches then
  a combine** (`batchRecords`, `PARTIAL_SYSTEM`, `combineMessage`, `COMBINE_SYSTEM`): records numbered once for the
  whole question, grouped by session (`RecordForModel.group`), cut so `answerMessage` sends each batch whole (a
  session is split only when it alone does not fit; the notes go in every batch); each part may answer `NOTHING`
  (`isNothing`) and is then left out; the combine gets the parts' answers and the notes, **never the records**, and
  is told to keep the citations as given (parts too long together are combined in groups first, `combineGroups`,
  at least two a group, so each round halves them and the last call stays a batch's size), so `[n]` stays global and `citedNumbers` on the combined answer marks the
  facts as for any answer. Only the combine may propose a note. One batch runs the ordinary answer step. Tokens and
  time are summed over the calls. A re-answer of a Thorough exchange answers in parts too (`AskOptions.thorough`
  from the source's scope).
- **Kept questions are local** (`knowledge_queries`, migration 8): no sync trigger and no
  `SYNC_ENTITIES` entry, like the network rollups, because a row says what one person asked. The
  question is passed through the PII string filter (`filterText`, honouring `piiFilter`) before it is
  kept or sent anywhere. A question left `running` by a restart is marked failed at startup; at most
  2 run at once (429 beyond). Its progress is `knowledge:query` frames, at most one per 100 ms per
  question, and always the last. `/k/<id>` is a kept question's address (`export/urls.ts` and the web copy, with
  `?view=knowledge` in both `VIEW_NAMES`), and `/api/resolve` looks in `knowledge_queries` only while
  `silica.enabled` (`TurnStore.resolveKnowledge`). The status's probe of the service is reused 10 s
  (`?probe=1`, Settings' Test, asks again): `silica_status` runs a store check. Overlapping status
  calls share one probe, each of its calls has 8 s (`PROBE_DEADLINE_MS`, not the lookup's 25 s), and
  while an operation writes the store the last answer is kept: Settings polls status every 2 s then,
  and probes used to pile up against the store being swapped. A kept question's saves are caught and
  logged (the question still ends and sends its frames): its run is a detached chain, and a throw
  there was an unhandled rejection, which ends the process.
- The no-network test holds `knowledge/` to one `fetch`, in `silica-client.ts`, whose address is
  `url()`, built in `server.ts` from `getConfig().silica.url` and nothing else.
- The model is "configured" by `modelState` (`analysis/engine.ts`), the one rule; it plans and answers
  through `AnalysisEngine.complete()`, which shares the providers, queue and concurrency limit.
- `LAYMAN_SILICA_URL` / `LAYMAN_SILICA_TOKEN` are the lowest layer, and `saveConfig` leaves out
  a value equal to them (`withoutEnvSilica`), or the first save would pin it in `layman.json`.
- `silica.token` rides `session:config` like the other secrets (`analysis.apiKey`,
  `openWebUiApiKey`); a redacted browser config would fix them all at once.

### Text to speech

Reads agent responses aloud through a [speaches](https://github.com/speaches-ai/speaches) server
(OpenAI-compatible, default port 8000). Off by default; Settings → Data → Text to speech.

```
packages/server/src/routes/tts.ts     proxy: /api/tts/{speech,voices,models,test}
packages/web/src/lib/tts-text.ts      markdown → speakable prose
packages/web/src/lib/tts.ts           TtsPlayer singleton: queue, LRU blob cache, playback
packages/web/src/hooks/useTTS.ts      auto-speak: watches the event stream
packages/web/src/components/tts/      SpeakButton, TTSBar
```

Three trigger paths: the **speaker button** on turn headers, agent-response log rows and highlight
detail; **auto-speak** (`none` | `final` | `all`); and **`?play=1`** on a `/t/` or `/h/` URL,
consumed once in `useLaymanRoute`'s inbound half and never re-emitted.

`TtsPlayer` is a module-level singleton, not store state — there is one pair of speakers, and speech
must outlive the component that started it. It exposes a `useSyncExternalStore`-compatible
`subscribe`/`getState`. Its audio layer is injected (`TtsRuntime`) so the queue semantics can be
tested in node, where there is no `Audio` and no `URL.createObjectURL`.

### Multi-host sync

A **central** instance collects recorded data from many **remote** instances; each remote keeps
recording locally and pushes to central, optionally **mirroring** (pulling) everything else back.
`sync.role` is `standalone` (default) | `central` | `remote`. The design is in this section;
user-facing summary in [`docs/features.md`](docs/features.md#multi-host-sync). The pieces live in `packages/server/src/sync/`
(`identity`, `state`, `entities`, `journal`, `tokens`, `applier`, `pusher`, `puller`, `presence`,
`stats`, `routes`, `protocol`), wired from `server.ts` by `reconcileSync()` on config change.

Four rules that must not be relaxed casually:

- **The journal is written by SQLite triggers, never by application code** (migration 2 in
  `db/database.ts`). Every recorded-data write — the recorder, bookmark/highlight stores, the raw
  `UPDATE`s in `server.ts` and `pii/purge.ts` — is captured into `sync_log` by `AFTER
  INSERT/UPDATE/DELETE` triggers. A new recorded-data write site therefore needs no instrumentation,
  but a new *table* worth syncing needs a trigger plus a `SYNC_ENTITIES` entry. A session delete
  journals one cascade row, not one per event.

- **Remote data never goes through `EventStore`**. `SyncApplier` writes straight through the
  entity tables; feeding remote rows through `EventStore.add()` would re-record them and a historical
  backfill would evict every live event. Live remote presence rides `RemoteSessionRegistry` +
  ordinary `event:new` frames, not the store.

- **Origin ownership.** A row's `host_id` is its origin. Sessions/events/qa are edited only by their
  origin; curation (bookmarks, folders, highlights) is editable only on the host that created it and
  read-only elsewhere (server returns 403, client hides affordances). Push forces the authenticated
  pusher's origin; **pull passes `trustRowOrigin` so a mirrored row keeps its true origin** — do not
  drop that flag or central becomes the apparent author of everyone's data.

- **Identity is established before any recorded-data write** (`ensureHostIdentity` after
  `openDatabase`), because the triggers read `sync_state.hostId`. `sync.hostId` is deep-merged in
  `config.ts` so a partial Settings update can never blank it and orphan every row.

- **A position means something only together with the journal it is about.** `sync_state.journalId` names this database's
  `sync_log`; central sends it in every answer (`hello`, `push`, `snapshot`, `changes`: a swap can fall between two
  requests), and `SyncState.meetJournal` starts a direction over when it differs from `push_journal` / `pull_journal`.
  Never replace this by comparing numbers: a journal that went back soon grows past the old position, and
  `last_push_seq` is null after a backfill. The comparisons there are only for a file swapped by hand and for the first contact,
  where a central that confirms nothing (`unconfirmed`) counts as a new one.
  Every file that takes the database's place goes through `prepareReplacement` (`sync/replacement.ts`): a new journal
  for a restore and a rebuild (after `addRecordedSince`, which copies `sync_state` over), the old one for Undo.
  `headSeq()` is the highest seq ever given, not `MAX(seq)`, which is 0 once compaction emptied the log.

- **A re-send must cost central nothing for what it has**: `upsert` writes only a row that differs, or the triggers
  journal it and every mirror downloads it again. And it must not bring back what was deleted: a remote's compaction keeps its
  own delete lines, and a backfill sends them (`readDeletions`), but only for what is not here now (a rebuilt journal may
  lack the later line). Central journals one even for a record it lacks (`recordDeletion`), or a mirror keeps it. A snapshot
  holds no deletions, so the journal is read after it (`restartPull`): all of it for another journal, where the old position
  numbers other lines, and after `resync`, where it is older than the first line. A suppressed session's events and
  Q&A are skipped with it. Known gap: a session deleted and then resumed gets its older events back from a backup.

- **A delete applies only to its owner's record** (`SyncApplier`): a push deletes what the pusher owns, and a mirror what
  the deletion's `hostId` owns, never its own. Backfills send old deletions, also of sessions imported from another machine.
  A session row older by `last_seen`, or without the `cwd` the stored one has, never replaces it (`isPoorer`): a rebuild makes
  such rows. Do not use `updated_at` for this; no edit moves it.

- **A page looks at 5,000 records at most** (`PAGE_SCAN`, `sync/entities.ts`) and may be empty with a `next`; only
  `next: null` is the end. Filling it would read the whole table at once where nearly all records are another machine's,
  and the session index would sort the host's whole history per page: both hold up hooks.

- **The glove network rollups are deliberately not synced** (`net_sessions`, `net_destinations`,
  migration 3; their time axis `net_hours` and `net_runs`, migration 6; `netobs/persist.ts`). No triggers, no `SYNC_ENTITIES` entry. They record where one
  host's sandboxes browsed, and syncing them would ship that to a central instance. Do not "fix" this
  by adding them to the journal.

- **IP addresses kept by `glove.showIpAddresses` never cross hosts**, for the same reason. With the
  PII filter on, every outbound sync path (push, `/api/sync/snapshot`, `/api/sync/changes`) redacts
  event rows in full. Central cannot tell a gloved session from a renamed one, so "keep what the
  origin recorded" is not an option. The redaction lives in the entity readers an outbound path must
  use (`loadOutbound`, `page`, `pageExcludingOrigin` in `sync/entities.ts`, each taking a required
  `piiFilter`), so a new path cannot forget it; plain `load` is for local reads only.

### Key design decisions

- **Chat pieces are shared, not copied** (`components/chat/`): `ModelPicker` (the compact model `<select>`; its list from
  `useModels()`, one fetch of `/api/models` for Settings' provider and endpoint shared by every picker on the page and
  kept per provider, endpoint and key (hashed), a success five minutes, a failure asked again at the next mount or Settings change), `ChatExchange` (Q/A, Copy, the meta line, a slot after it), `ChatMeta`,
  `PendingExchange` with `usePendingAsk()`, and `ReplyBar` (the question box). Investigation's Chat and the Knowledge
  tab both use them; a change to how a question and answer look is made there once.

- **An expanded Logs row has one Copy, and what it copies is `eventCopyText()`** (`lib/event-copy.ts`): the body's sections in the order shown, whole, as source text (a new body section goes there too). Its text is unboxed so the first line carries the actions and the body repeats nothing: `PlainBlock`, and `flat` on `CommandBlock` / `DiffBlock` (the Investigation panel keeps the boxed forms). Anything cut behind "show more" uses `usePrintExpandable()`, since print hides the button.

- **Dashboard panes live in the store, not the Dashboard** (`dashboardOpenPanes` /
  `dashboardSettledPanes` in `sessionStore.ts`): the Dashboard unmounts whenever another view is
  shown, and with the panes in component state every session was new again on the way back, so a
  closed pane reopened. A pane opens by itself once (`panesToOpen` in `lib/session-state.ts`); after
  that it is the user's. A **quiet** session (`SessionInfo.quiet`: only `events/quiet.ts` types,
  e.g. `instructions_loaded`, `config_change`) is held unsettled while `dashboardHoldQuiet` is on and
  opens when its first real event clears the flag. The flag is the server's (`EventStore`), seeded
  for a session first seen after a restart from its recording (`recordedActivityProbe`), because the
  client holds only the last 100 events and would call a busy session quiet.

- **Subagent events are tagged at ingest** (`subagentScoped` in `hooks/handler.ts`, from the
  `agent_id` Claude Code puts on every hook fired inside a subagent). The old time-window tagging at
  `SubagentStop` stays only as a fallback: it also caught the parent's own calls whenever a
  background agent ran beside it. A subagent's number (`data.subagentN`, which its chip and colour
  follow) is stamped by `EventStore`, never counted by a view: each view holds a different window
  of a long session. Detail in `docs/harnesses/claude-code.md` → Hooks.

- **Blocking hooks**: `PreToolUse` and `PermissionRequest` (Claude Code) and `PreToolUse` (Cline) suspend the agent process until `PendingApprovalManager.resolveApproval()` is called. Claude Code's timeout is 300s (configurable); Cline's is 25s (Cline hardcodes 30s).

- **`permission_request` vs `tool_call_pending`**: Both create pending approvals server-side (needed for blocking), but `usePendingApprovals` filters out `PermissionRequest` from the UI count since the browser can't act on them — the user must respond in their terminal.

- **Session tracking**: Sessions are derived from `trackSession(sessionId, cwd)` called on every incoming hook. If the sessions map is empty on connect (server just started), `getSessions()` falls back to scanning event history for unique sessionIds (cwd will be empty until the next hook fires).

- **Type duplication**: `EventData`, `TimelineEvent`, `AnalysisResult`, and the WebSocket protocol types exist in both the server (`packages/server/src/`) and the client (`packages/web/src/lib/types.ts`, `ws-protocol.ts`). They must be kept in sync manually — there is no shared package.

- **`resolveId()` prefix matching is a range scan, not `LIKE`**: `TurnStore.lookup()` (`turns/store.ts`) resolves a prefix with `col >= prefix AND col < successor(prefix)` rather than `col LIKE 'prefix%'`. SQLite's LIKE-to-index-range-scan optimization is disabled by default whenever the pattern contains letters, because `LIKE` is case-insensitive by default and a BINARY-collated index can't satisfy that without `PRAGMA case_sensitive_like`. Since ids are opaque hex/uuid strings, a plain range comparison is both index-eligible unconditionally and the correct (case-sensitive) semantics — don't revert this to `LIKE` for readability.

- **`EventStore.setStringFilter()`**: `attachLaymans()` writes `event.laymans.explanation` directly, bypassing `EventData` and therefore the `dataFilter` PII redaction every other field gets. A separate `stringFilter` hook (wired in `server.ts` next to `setDataFilter`) redacts it at the same point. Any future field that rides outside `EventData` needs the same treatment — it will not be filtered by default.

- **Docker mounts**: The container mounts `${HOME}/.local/share/layman` (Layman's own data dir — `layman.db` and `layman.json`; see storage note below), `${HOME}/.claude` (Claude Code hooks/commands/StatusLine relay), `${HOME}/.config` (OpenCode detection/commands), `${HOME}/.vibe` (Vibe log watching), `${HOME}/Documents/Cline` (Cline hook script installation), `${HOME}/.codex` (Codex hook script installation and hooks.json), and `${HOME}/.pi` (pi extension installation). The `HookInstaller` runs inside the container and writes through these mounts to the host filesystem. **glove is not mounted by `docker-compose.yml`**: Layman and glove are independent projects that meet only when the glove extension is enabled, and someone who only uses Layman must never get a `~/.glove` folder (Docker creates a missing bind source). The glove mounts are opt-in overlays the Makefile adds only when glove's own folders already exist: `docker-compose.glove.yml` mounts `${HOME}/.glove` **read-only** for `GloveSource` and the network views, because writing into a sandbox is exactly what the feature must not do; `docker-compose.glove-control.yml` mounts `${HOME}/.glove/control` writable over it, only if it exists, so Layman can write a session's `rules.json` — and nothing else — by glove's ownership contract (`netobs/writer.ts`; never create the directory; Layman-only temp file, explicit `chmod 0644`, no chown, atomic rename). **Layman never creates, chmods or relabels anything under `~/.glove`**; anything glove needs there (folders, permissions, SELinux labels) is glove's to do, and is asked of glove through a plan in its `docs/planning/`. SELinux-enforcing hosts are unsupported for the glove integration (glove itself does not run there yet); never add `z`/`Z` to the glove mounts. The whole `~/.glove` is mounted (not just `observe/`) so Layman can read `~/.glove/registry.json` — glove's list of sessions and their grants — alongside the observe exports; session directories themselves are never mounted (see `docs/extensions/glove.md`).

- **Silica beside a containerized Layman is an opt-in overlay too** (`docker-compose.silica.yml`, added by
  `scripts/silica-compose.sh`, the one copy of the rule, only when the deployment file exists for the default store
  folder **and** the user's own Silica image exists; Layman ships no Silica image). Rules: the whole
  `<data dir>/silica` is mounted **read-only** into Silica with `state/` writable over it, never the store alone
  (Generate swaps the store in by rename, and a mount of the store would keep the deleted folder), so Silica reads
  and Layman writes, the corrections included; the state mount is `/config/state`, because the deployment file's
  `state: state` is relative to the file and beats `SILICA_STATE_DIR`. Silica runs as `0:0`, capabilities dropped:
  the same user as Layman's container, which owns the folder (root under rootful Docker; Generate makes the store
  0700), and Layman makes `state/` beside the deployment file, so the host-side script writes nothing in `silica/`.
  Silica listens on `0.0.0.0` there and refuses to without a token: `LAYMAN_SILICA_TOKEN` (created once by `--token`
  in `<data dir>/silica.token`, mode 0600) is the only thing that
  makes the generated deployment file name `server.tokens` (the variable, never the token), Layman rewrites the
  file at startup (`KnowledgeGenerator.refreshDeployment`) and the `silica` service waits for Layman's health check,
  so a store made before the overlay still starts. No published port. `LAYMAN_SILICA_URL` / `LAYMAN_SILICA_TOKEN`
  replace a **saved default** (the loopback URL, an empty value: any Settings save writes the whole block), on load
  and on update, but never a value the user chose (`envOverDefaults`, `config.ts`); the status's
  `silica.container` (`containerState`) tells Settings when a chosen value beats the overlay's.

- **Storage is harness-agnostic, not inside `~/.claude`** (`config/paths.ts`). Layman's SQLite
  database and runtime config are its own data, not Claude Code's — a user may run only Codex, Vibe,
  or pi and never install Claude Code. They live in an XDG data dir resolved as
  `$LAYMAN_DATA_DIR` → `$XDG_DATA_HOME/layman` → `~/.local/share/layman`. In the Linux container this
  resolves to `/root/.local/share/layman`, which docker-compose bind-mounts to the host's
  `${HOME}/.local/share/layman` — still a **host** file, never a Docker volume, so the DELETE
  journal-mode reasoning is unchanged. Historically both files lived in `~/.claude/`;
  `migrateLegacyData()` (run before `loadConfig`/`openDatabase` in `index.ts`) **copies** them to the
  new location on first launch when the new file is absent — non-destructive (originals kept as a
  backup), idempotent, and doubling as a restore path (dropping a backed-up `~/.claude/layman.db` in
  place is adopted on next launch). All recorded events are keyed by harness (`agent_type`) but never
  depend on that harness still being installed: history for a removed harness is preserved, and the
  setup-status route surfaces it as "N recorded sessions kept" via `countRecordedSessionsByAgentType`.

- **`handler.ts`'s agent-type allow-list is a required edit for every new harness.**
  `handler.ts:96-107` resolves `agent_type` through a hardcoded chain that falls through to
  `'claude-code'`. An unrecognised value is **not** an error: sessions appear, events flow, and
  everything looks fine — but the harness attribution, the auto-activate toggle and the per-client
  approval setting all quietly target the wrong client. There is no registry to add to and nothing
  fails loudly, so this is the single easiest thing to miss when adding a harness. It is the reason
  `handler.pi.test.ts` asserts `agent_type: 'pi'` resolves to `'pi'` and not to `'claude-code'`.

- **pi-specific design decisions live in `docs/harnesses/pi.md`** — why pi gets a TypeScript
  extension rather than shell hooks, why `NativePiSource` yields no root when the extension is
  installed, why tool-call blocking is opt-in and server-gated, how the live stream is bracketed,
  and what the extension awaits. The drift/blocking interaction below is the one piece that stays
  here because it is cross-cutting.

- **"Cannot block" is a kind of auto-allow, and must be handled as one everywhere.** The orange-level
  drift reminder rides back on `permissionDecisionReason`, which is only ever set on a branch that
  returns a decision. The `!canBlock` check therefore belongs in `handlePreToolUse`'s *drift* branch
  as well as in the auto-allow check below it: with it only below, a harness Layman may not block
  fell past the drift branch and returned a bare `{}`, silently discarding the reminder for exactly
  the configuration that has no other channel for it — pi with approvals off, its default. The
  extension correspondingly surfaces an allow-*with*-reason through `ctx.ui.notify` rather than
  looking only at `permissionDecision === 'deny'`.

  The same applies to a **red** level, and less obviously: `DriftMonitor.checkPreToolUse()` returns
  `shouldBlock` and `shouldRemind` as mutually exclusive *alternatives* — the red branch returns
  before the orange one is reached — so a red result on a harness Layman may not suspend matched
  neither branch and fell through to the bare auto-allow. That inverted the severity ordering: pi
  got a reminder at orange and silence at red. `handlePreToolUse` therefore demotes an unhonourable
  block to a reminder explicitly, recording the `drift_alert` the block branch would have. Losing
  the block is the point of the toggle; losing the signal never was.

- **Export to PDF is the browser's print, restyled** (`@media print` in `packages/web/src/index.css`).
  It prints light by redefining every colour token with the print theme's values (`PRINT_THEME`,
  Daylight, in `lib/themes.ts`), which `appearanceCss()` writes as an `@media print` block next to
  the screen theme: there is no second palette in `index.css`, and neither the screen theme nor
  the user's overrides reach the page. It is written by script, which is fine: without the app's script there
  is no transcript to print. A component prints correctly only if its colours come from
  `var(--…)`. A hex literal stays dark on white paper, which is how the export used to print as
  black bars (`theme-literals.test.ts` now forbids them). Two more traps: the stream's
  ancestors are made `overflow: visible` so the whole transcript prints, which requires
  `min-width: 0` on them too, or one unbreakable line widens the page to 27,000 px and it is
  clipped; and Tailwind 3 drops opacity modifiers on arbitrary variables (`bg-[var(--ok)]/10` emits
  nothing), so for a theme token use its Tailwind colour (`bg-ok/10`, see "Themes are data"), and for
  anything else `bg-[color-mix(in_srgb,var(--x)_10%,transparent)]`.
  Print layout is driven by data attributes, not body classes: `data-print-hide`, `data-print-stream`
  (the Logs transcript), `data-print-tail` / `data-print-pane` (Dashboard panes; `RecentTail` keeps
  each to its last 20 rows while printing) and `data-print-stack` (side-by-side panels print one after
  another). Print hides every button, so content collapsed behind one (a `maxLines` code block or diff,
  a Thinking block) must render in full while printing: hold a disclosure toggle in
  `usePrintExpandable()` rather than `useState(false)` (`hooks/usePrinting.ts`, which also exports
  `usePrinting()`), or the export silently truncates.

- **Themes are data** (`packages/web/src/lib/themes.ts`, pure; DOM side in `lib/theme-runtime.ts`).
  Each theme defines every colour token components use as `var(--…)`; `applyTheme()` writes the
  resolved one as an `@media screen` stylesheet, never an inline style on `<html>`, which would beat
  the print palette. `themeProblems()` is the one rule check (tests run it on every theme;
  Settings uses `themeProblemsWith`, which lays the user's overrides on the theme and drops a
  `KNOWN_PROBLEMS` exception once either of its colours is the user's): WCAG AA for text/body/muted and the status colours used as text on
  bg/raised/card, 3:1 for network colours, and `--accent`/`--accent-hot` ≥ 0.12 OKLab ΔE from that
  theme's `ok`, `warn`, `error` and severities (`--warn` means MEDIUM risk, so an accent near it
  misleads). Exceptions are named in `KNOWN_PROBLEMS` and a test fails when one goes stale. Stored
  appearance goes through `normalizeAppearance()`, so a stale config can never blank the page. Classic must equal the
  `:root` block in `index.css`; change both or neither. A canvas/SVG view that reads colours once
  depends on `useThemeVersion()` to redraw (`theme-literals.test.ts` allows reading a colour value, `readToken` or
  `getComputedStyle`, only in a component or hook that puts `useThemeVersion()` in a dependency array); an SVG or xyflow view drawn with `var(--…)` needs nothing. A new token goes in `TOKENS`, every theme and `:root`.
  Tailwind's colours are generated from `TOKENS` (`lib/tokens.ts`, import-free because the
  Tailwind config loads it in Node): each is its `var(--…)`, and at an opacity a `color-mix`, so
  `bg-ok/10` and `bg-ok/[35%]` work, unlike `bg-[var(--ok)]/10`, which Tailwind 3 drops (a test
  fails on that form). `font-sans`, `font-ui` and `font-mono` follow `--font-ui` / `--font-mono`.
  Mind the names: `bg-bg-code` is the code background, `bg-code` paints with the code *text* colour.
  No component, `lib` file or stylesheet holds a colour literal (`theme-literals.test.ts` fails on
  any hex or non-black `rgb()` outside `themes.ts` and `index.css`'s `:root` blocks; black stays
  allowed for shadows and scrims). In a style, an SVG attribute or a table, use `var(--…)` or
  `tokenColor(token, '15%')` (`lib/tokens.ts`, the same helper the Tailwind config uses); colour
  tables such as `lib/event-styles.ts` hold token names. A canvas cannot read `var()`: resolve with
  `readToken()` and redraw on `useThemeVersion()` (the Minimap does). A shade between two tokens is
  a `color-mix` of them (the network alarm's `ALARM` mixes `--error` with `--text`, and
  `alarm.test.ts` holds it to AA in every theme), never a new hex. A hover on a filled button mixes
  the fill toward `--text` (`hover:bg-[color-mix(in_srgb,var(--ok)_85%,var(--text))]`), never
  `/85`, which lightens it under `--text-on-fill` in a light theme.
  The choice is the config's `appearance` block (`AppearanceSchema` in the server's
  `config/schema.ts`; it replaced the old top-level `theme`, which `migrateTheme` reads once:
  dark → classic, light → daylight). The server mirrors the theme ids, choices and defaults, and a
  web test (`appearance-config.test.ts`) fails when the copies differ: a new theme goes in both. A
  stored value the server does not know falls back to its default field by field (a stale
  `layman.json` must never stop startup), but an *update* holding one is dropped
  (`validAppearanceUpdate`), keeping the current choice. `appearance` is deep-merged like `sync`,
  except `overrides`, which is kept per theme (`{ classic: { bg: … }, daylight: { … } }`) so a colour
  chosen for one theme never lands on another (under Follow the OS both halves show). An update
  replaces each theme it names whole, so one colour can be removed and `{}` clears the theme; a
  theme's map with any bad entry is dropped whole (keeping that theme's current map), or it would
  wipe the others. Config sources (`mergeAppearance`) take `overrides` whole from the highest that holds
  an overrides object, even `{}`, never per theme, or colours cleared in Settings would return from a
  lower source. Rule breaks in overrides are listed in Settings (`themeProblems`), never refused. Updates are never migrated: a
  stale tab sending its old config (`theme: 'dark'`) must not overwrite the choice. `useAppearance()` applies
  it on every `session:config` and remembers it in `localStorage`, which `main.tsx` applies at load
  so a non-default theme does not flash Classic first. Settings → Appearance (`AppearanceSection`) only sends config updates; it never
  applies a theme itself, so every tab changes from the same `session:config`. Each stylesheet block
  sets its theme's `color-scheme`. Motion is applied as `html[data-motion]` (`index.css`), already
  capped by the OS's reduced-motion setting; code that animates itself (eased scrolling,
  `scrollIntoView`) asks `motionIsFull()` / `scrollBehavior()` (`theme-runtime.ts`), never
  `prefers-reduced-motion`, or Off would not stop it. Spacing, corners and lines follow
  the appearance: Tailwind's padding/margin/gap/space and `rounded*` scales and `border` width are
  scaled in `tailwind.config.ts`, and an inline style writes `sp(8)` / `sp('4px 8px')` and `rad(6)`
  (`lib/density.ts`) and `var(--stroke)` for a 1px line, never a bare px value
  (`density-literals.test.ts` fails on one). The numbers in the code are the Compact design (the
  default, `--density: 1`; Comfortable is 1.3) and Classic's 6px corners (`--radius-scale` is the
  theme's radius over 6). Not yet covered: px values in component `.css` files, SVG geometry.

- **One session across the tabs** (`lib/session-selection.ts`, pure). The session views (Logs, Activity, Matrix, Gibson; not Knowledge, which owns its scope) show `activeSessionId`; the network tabs show `netToken`. They are kept as one choice: the header's `setActiveSession` also sets `netToken` for a gloved session, and the Network picker goes through `pickGlove`, which sets `activeSessionId` to that glove's newest Layman session (never `setNetToken`, which is only for filling in the default and must not move the other tabs), and a network `?glove=` link chooses the same way (`gloveChoice`); a glove the Network tabs filled in or kept from an earlier visit never replaces a session chosen on purpose, but with nothing chosen ("All sessions", which would show the newest live session) leaving the network tabs for a session view takes their glove (`setViewMode`), or the tabs disagree about what the user was just looking at. A glove session with no prompt yet has no Layman session (pi writes its transcript at the first prompt), so it is chosen as `awaitingGlove` (only with `activeSessionId` null), listed in the header's picker, addressed `?glove=` on a session view, and turned into its session by `setSessions` when one appears (`switchToNewestSession` does not overrule it). Only a live glove can be awaited (`selectGlove` takes its liveness): an ended or history-only glove with no listed session had its prompts, so choosing it leaves the selection alone, and an awaited glove that glove stops listing as live is dropped (a `useNetStore` subscription). While a glove is awaited, nothing that reads `activeSessionId === null` as "all sessions" may show other sessions' data (events, metrics, the prompt box, speech). A view picks its session with `viewTarget`, never `pickSession` alone, or the newest-live fallback overrules an awaited glove. The Styx feed takes the glove id as `session=` for it.

- **One tab order, one arrow-key rule.** `headerTabs()` (`lib/header-tabs.ts`, pure) is the only list of header tabs (the core tabs together, Dashboard to Prompts, then each extension's group; a new extension's tabs go after the core ones, never between them): the Header renders it and ←/→ walk it (`currentTabIndex`, `neighbourTab`), so they cannot disagree. `arrowKeysFree()` (`lib/arrow-keys.ts`) is the only rule for when a global arrow handler may act (not while typing, not with a modifier, not in a dialog, not inside `[data-own-arrows]` or an ARIA widget role); a component that uses arrows while it has focus marks itself `data-own-arrows`. Logs moved from ←/→ to ↑/↓ for this reason. Per-tab visibility (`styx.matrix`, `styx.gibson`, `styx.tabs.*`, `glove.network.tabs.*`, deep-merged in `loadConfig` **and** `updateConfig`) is decided only in `lib/tab-visibility.ts` and applied in `headerTabs()`, so the strip, ←/→ and the letter shortcuts agree; a hidden tab is unlisted, never unreachable: its deep link renders a "hidden" message, never a redirect.

- **`/api/fs/browse` lists names only** (`routes/fs-browse.ts`, behind Settings' Browse… buttons: `PathRow`, `PathPicker`). It stays within the home folder and Layman's data folder by `resolve` + `realpath` containment (a path outside both is clamped to home; a symlink leading out is not listed), never reads a file's contents, never creates, chmods or touches anything (least of all under `~/.glove`), and returns `~/…` host paths (`tildeHostPath`, `HOST_HOME`-aware) so a pick works natively and in Docker, where `expandHome` reads it back. Do not widen it.

- **Auto-activate**: The `autoActivateClients` config array (in `~/.local/share/layman/layman.json`) lists client agent types (e.g. `'claude-code'`) whose sessions should auto-activate without requiring `/layman`. When a hook event arrives from a matching agent, `handler.ts` calls `gate.activate()` before the gate check, so events flow immediately. The toggle is in Settings → Connection → Harnesses on each client's row. Off by default.

- **Duplicate prompts are collapsed at extraction time, not deleted from the DB**: the hook
  double-registration bug (below) recorded ~800 `user_prompt` rows twice, and those rows are still
  in `layman.db`. `extractTurns()` treats a `user_prompt` whose trimmed text matches the
  open turn's and lands within `DUPLICATE_PROMPT_WINDOW_MS` (1 s) as the same prompt, absorbing it
  into that turn. The window is measured, not guessed: 741 same-text pairs are <100 ms apart, 794
  within 1 s, and then nothing until 1 s+ (20 in 1 s–1 min, 34 beyond) which are genuine re-sends.
  Without this, each duplicate opens a phantom empty turn that owns the *previous* turn's trailing
  `agent_response` — the `Stop` hook races the next `UserPromptSubmit` — which mis-pairs the
  transcript, exports and TTS alike. Collapsing rather than backfilling keeps history intact and
  fixes every consumer at once. **The window must stay identical in `extract.ts` and `turns.ts`** or
  client and server disagree about how many turns a session has. `extractTurn()` / `TurnStore.getTurn()`
  still resolve a collapsed duplicate's id to the surviving turn, so links minted before the fix work.

- **History enrichment must never touch a session recorded live** (`recovery.ts`). `importSession()`
  is idempotent only in the sense that `INSERT OR IGNORE` dedupes on *id*, and the two producers do
  not agree on ids: live events get `randomUUID()` (`events/store.ts`) while every transcript parser
  mints a deterministic id from the file. Re-parsing a live-recorded session therefore inserts a
  second full copy of it rather than enriching it. The harnesses with a `parseAfter` cutoff escape
  this only incidentally — the cutoff excludes what is already recorded — which is not a property to
  build on, so the whole-file fallback both skips `source === 'live'` sessions and filters against
  the recorded ids explicitly. A test that seeds "live" events using the *parser's* ids proves
  nothing; it hands the upsert something to collide with and hides the bug.

  Two harness-specific enrichment details moved out of this file: how a resume/fork transcript is
  keyed by the session id in its contents rather than its filename (claude-code) is in
  `docs/harnesses/claude-code.md`, and how history import discovers glove pi sessions is in
  `docs/extensions/glove.md`.

- **`toolFilePath()` takes an optional `toolName` because `path` is overloaded** (`events/tool-input.ts`,
  mirrored in the web copy). pi names its file argument `path`, and claude-code's `Grep`/`Glob` use
  the same key for the directory to *search*. With `path` outranking `pattern`, every search in a
  session summarised as the same repository root — in Logs rows, the dashboard tail, `EventCard` and
  the markdown export — and the `pattern` fallback below it was unreachable. Pass `toolName` at any
  call site that renders a summary. Access tracking does not need it: `extractAccess()` switches on
  the tool name and handles `Grep`/`Glob` explicitly.

- **Never register a claude-code hook that *replaces* harness behaviour.** `WorktreeCreate` and
  `WorktreeRemove` look like notifications but take over git worktree handling, so Layman's
  observe-only hooks broke worktree creation. They are in `RETIRED_HOOK_EVENTS` and removed on every
  server start; check the hook reference before adding any new event. Detail in
  `docs/harnesses/claude-code.md`.

- **Claude Code hook & StatusLine design decisions live in `docs/harnesses/claude-code.md`** —
  structural (not tagged) hook identity and self-healing idempotent install, per-matcher hook
  removal, orphaned project-level hooks (`layman repair-hooks`), the single-slot StatusLine
  composition, `session_metrics` routing, and partial-payload handling.

- **Drift monitoring design**: Drift scores use EMA smoothing (alpha 0.3) so a single LLM spike doesn't trigger alerts. Blocking at red level reuses `PendingApprovalManager` (same as tool approval). The two algorithms run in parallel via `Promise.all`. Cumulative prompt scope means every user message expands the session goal — only agent-initiated scope creep counts as drift. Per-item false-positive dismissals are injected into the LLM prompt to prevent re-flagging without resetting scores.

- **SQLite runs in `journal_mode = DELETE`, not WAL** (`db/database.ts`). `~/.local/share/layman/layman.db`
  is a *bind mount* into the container, and on macOS that is FUSE-backed (virtiofs / gRPC-FUSE). WAL needs
  an mmap-coordinated `-shm` file and correct cross-process advisory locks, neither of which such a
  mount reliably provides — it is a documented way to corrupt a database. This is not hypothetical:
  on 2026-08-05 the database was found malformed (`btreeInitPage()` error 11 on two `recorded_events`
  pages, three indexes with wrong entry counts) and was rebuilt with `sqlite3 .recover`, losing zero
  rows. DELETE mode costs write concurrency Layman does not use — one writer process, one small row
  per hook event. WAL would be safe and faster on a *native* install; detect that before switching
  back rather than assuming WAL is the better default.

- **Database damage is repaired only where nothing can be lost** (`db/health.ts`, `DatabaseHealth`). An index
  that disagrees with its table is rebuilt (`REINDEX`) after a copy; any other finding is `damaged`: nothing is
  written and the user is told (`db:health` frame, `DatabaseBanner`, Settings' `DatabaseRow`). Do not widen
  `repairableIndex` to page or uniqueness findings. The check runs before the migrations (`openDatabase`'s `onOpen`),
  which would throw on the same damage, and synchronously on the one connection: on its own it would hold a read lock
  for seconds and the recorder's writes would be dropped. `backupDatabase` must never run inside a transaction
  (closing any handle on the file drops this process's POSIX locks). A timer that touches SQLite goes through
  `dbHealth.guard()`, and a `catch` around SQLite work passes the error to `dbHealth.report()`;
  `startServerRepairing` checks and retries once when start-up itself meets damage (the daily check may not be
  due); `onUncaught` in `server.ts` is the last net, for `SQLITE_CORRUPT*` and `SQLITE_NOTADB` only.

- **One supervisor owns the server's address** (`supervisor.ts`): the full server, or `recovery-server.ts` when
  opening the database fails with corruption that `startServerRepairing`'s retry did not mend. Changing the database
  file is always stop, rename, start in the same process (native installs have no restart policy), and the server is
  rebuilt, never handed another `db`. So `stop()` must really end everything: it answers held approvals
  (`PendingApprovalManager.close`), closes both servers through `closeWithin` (`http-close.ts`), never `fastify.close()` alone
  (it waits for a busy keep-alive connection's idle time, and not at all for the `::1` half of `localhost`), and closes `db` last. Work nothing awaits goes through
  `detached()`, and a timer that touches `db` and can fire late checks `db.open` (a watcher or sync pass that awaits checks that it still runs): a throw there would end the process.
  At the first start only corruption leads to the recovery server; after an action of the user's any `SQLITE_*` failure does,
  or a locked file would end the process in front of them.
  Restart with the config module's `getConfig()`, not the config the process started with.
  The recovery server never opens the database, reads no body (nothing may be refused for its size or syntax) and answers
  every `/hooks/*` with `{}`; never the hook handler's error answer, `ask`, which would interrupt the user. Its
  `/api/health` is 200, because the Silica container waits for it.

- **A backup has its final name only once it passed `integrity_check`** (`db/backups.ts`), so `-scheduled` and `-manual` mean
  sound, and pruning happens only after that: a copy of a damaged database must never displace a good one. The copy is
  `db.backup()` on the one connection (a second connection would restart it at every write and hold a read lock); the
  check is a child process (`node -e`, because the server is one bundled file): a worker cannot be ended inside
  `integrity_check`, so `stop()` would outlast Docker's grace. Pruning never touches a scheduled backup from before
  the last swap or a `records-missing` copy (they hold the only history; the date outlives that copy, in `db-backups.json`), nor any
  other kind, nor one dated in the future, which must not make a backup due every hour either. An unfinished copy is a whole
  database that no list shows: every path that gives one up removes it, and `start()` and `deleteAll` sweep. `stop()` awaits
  `backups.stop()` before `db.close()`. Restore puts a *checked copy* (`-restoring`) in place through `swap.ts`, never the backup itself,
  and prepares it while the old server still runs, so a bad backup costs no restart. The copy gets the sync tokens in use (`carryPeers`),
  or a revoked one would work again. After any swap on a sync remote, what is older than it is never read from transcripts by itself
  (`sentBefore` in `server.ts`): central holds it under other ids. Every route that changes a file
  goes through `fromOwnPage`; names come from `listBackups`, never from the request. `executePurge` needs `secure_delete`,
  or the purged text stays in free pages that every backup copies.

- **The database file is moved only by `db/swap.ts`**, with its `-journal` (`-wal`, `-shm`): kept without it, a half-written
  transaction reads as real data and `integrity_check` says ok. The step is written to `db-recovery.json` before each half,
  because the files alone cannot say whose journal lies at the path; `finishPendingSwap` runs before `migrateLegacyData`,
  which would copy an old `~/.claude/layman.db` into the gap. Nothing is deleted or renamed onto an existing file, and the
  swap forgets `db-health.json`, which is about the other file. Start empty first tries the full server
  again and sets the file aside only if that fails with corruption (its history can otherwise still be read, and a file
  another program has locked must not move); the routes (`db/recovery-routes.ts`, `/api/db/recovery*`) take a POST only from Layman's own page (`fromOwnPage`: a local or configured name, since Origin = Host also holds under DNS rebinding),
  since the main server's CORS allows any origin. The web decides between `App` and `RecoveryScreen` in
  `components/recovery/Root.tsx`, before `App` mounts and again whenever the connection drops or returns; the status is fetched, never a
  WebSocket frame, because the recovery server has no `/ws`.

- **A rebuild reads a copy, in a child process, and never decides by itself** (`db/rebuild.ts`, `rebuild-process.ts`, a second
  tsup entry, `salvage.ts`). Never a worker thread: closing the live file there would drop this process's POSIX locks. `salvage`
  walks each table's tree, notes the rowid ranges it could not read (`gaps`), and only for those tables scans the pages nothing
  leads to. Rows from there are *strays*, perhaps deleted ones: they go again when the damaged file's own indexes do not list them (an
  index that lacks a row the tree led to proves nothing) or the journal says so. A backup fills only gaps, never what the journal says
  was deleted (`deletions`, the one rule for both: a session's delete covers its events and Q&A, which have no delete lines, up to that line's `seq`,
  and not its bookmarks), never under another key than the index has for that rowid (rowids are reused), and never the `sync_` tables; keep it so, or a rebuild
  resurrects deleted sessions. Anything taken from the damaged file or a backup passes `brokenJson`, which SQLite does not check. Loss is counted from what the damaged file's own indexes list, and `atLeast` is set when they cannot
  be trusted: never show a zero that is not known. Sessions are made again for orphaned events only when session rows were lost.
  What is recorded meanwhile is named by `sync_log` lines after `journalSeq` (so compaction pauses while a rebuild is active), and
  `addRecordedSince` brings it over on **two connections, never ATTACH**: after a read meets damage, SQLite refuses every later write
  of that transaction, COMMIT included. The supervisor owns the rebuild, since it outlives a server; any other change of the file, a purge and
  a stop discard it. `POST /api/import/history` with `missingOnly` is the only import offered afterwards (see history enrichment).
  Startup work that only counts (`recomputeHostStats`) must not stop the server on damage: report it and go on.

- **TTS goes through a Layman proxy, not straight to speaches**: speaches only installs
  `CORSMiddleware` when `allow_origins` is configured (`main.py:182`), so a browser `fetch()` from
  the Layman origin to `http://localhost:8000/v1/audio/speech` is blocked out of the box. The proxy
  also keeps speaches' optional `api_key` out of client code. `tts.direct` bypasses it for users who
  have set `allow_origins` — that is the exception, not the default. Don't "simplify" this away.

- **Speech rate needs two controls because speaches has no pitch parameter**: its request body
  (`routers/speech.py:53`) accepts `speed` but nothing else rate-related. `speed` goes upstream and
  changes tempo with pitch preserved; `playbackRate` on the `HTMLAudioElement`, with
  `preservesPitch: false`, is the *only* way to pitch-shift. Both are exposed deliberately.
  The speed **slider** is capped at 0.5–2.0 (speaches rejects anything outside that with a 422)
  while the **schema** stays 0.25–4, since other backends differ.

- **The autoplay block is a state, not an error**: browsers refuse programmatic `play()` until the
  page has been interacted with, which is exactly how a `?play=1` link opened in a fresh tab
  arrives. `TtsPlayer` catches the rejection, sets `blocked`, and **keeps the utterance at the head
  of the queue** so `resume()` from a click plays it without re-synthesising. `error` stays null —
  it is a prompt ("Enable audio" in the TTS bar), not a failure.

- **Speech is strictly serial and deduplicated by event id**: two overlapping voices convey nothing.
  Everything queues FIFO, and the id doubles as the dedupe key so a re-render cannot double-queue.
  A `generation` counter guards the async gap: a `stop()` during synthesis must not produce a
  delayed utterance when the fetch finally resolves.

- **A reported speech error survives the next utterance starting.** `pump()` deliberately does not
  clear `error` — doing so erases the only report of why the last utterance failed, usually before
  it has been on screen long enough to read. It is cleared by `stop()`, `skip()`, `resume()`, or the
  bar's dismiss button.

- **`tts-text.ts` does not strip emoji or markdown emphasis**: speaches already runs
  `strip_emojis()` and `strip_markdown_emphasis()` on its input. Duplicating that here would be a
  second copy of someone else's rule that rots the moment they change theirs. What it *does* strip
  is the structural noise speaches leaves alone — fenced code, link URLs, headings, tables, HTML.

- **Auto-speak marks events seen even while it is switched off** (`useTTS.ts`). Otherwise enabling
  the toggle flushes every response accumulated since the page loaded — observed as a 12-utterance
  backlog before the fix. The `mountedAt` cutoff separately stops the WebSocket's 100-event replay
  from being read aloud on every page load.

- **`'final'` debounces rather than waiting for `Stop`**: an agent emits several interstitial
  messages between tool calls and only the last is the answer, but not every harness gives a
  reliable end-of-turn signal. A 2 s quiet period means the same thing and works across all five.

### Hook installer (`packages/server/src/hooks/installer.ts`)

Manages installation of hooks, slash commands, and the StatusLine relay for all supported clients. Key methods:
- `install()` — writes Claude Code global hooks and StatusLine relay to `~/.claude/settings.json`
- `installCommand()` — writes the `/layman` slash command to `~/.claude/commands/layman.md`
- `installStatusLine()` — writes the StatusLine relay script to `~/.claude/hooks/layman/statusline.sh` and sets `statusLine.command` in settings.json. If an existing statusLine command is present, composes with it (chains both).
- `uninstallStatusLine()` — removes the relay script and restores any previously configured statusLine command
- `installClient(id)` — installs a single client by id (`'claude-code'` | `'codex'` | `'opencode'` | `'mistral-vibe'` | `'cline'` | `'pi'`)
- `uninstallClient(id)` — removes integration files for a single client
- `installOptionalClientCommands(clientId?)` — installs the `/layman` command for detected optional clients; pass a `clientId` to restrict to one
- `installCodexHooks()` — writes bash hook scripts to `~/.codex/hooks/layman/` and merges entries into `~/.codex/hooks.json`
- `installClineHooks()` — writes bash hook scripts to `~/Documents/Cline/Hooks/` with `__LAYMAN_URL__` templated in
- `getStatus()` — returns installation state for all clients including StatusLine (used by the Settings UI); caller is responsible for merging `declinedClients` from config into the returned `SetupStatus`
- `uninstall()` — removes Claude Code hooks, command file, and StatusLine relay
- `isInstalled()` — returns true if Claude Code hooks are present

Each optional client has an `id` field (`'codex'`, `'opencode'`, `'mistral-vibe'`, `'cline'`, `'pi'`) used as the key in `declinedClients` config and in API routes. Optional clients are detected by checking whether their config directories exist on the host filesystem, plus a `signalFiles` check so an empty directory created by a Docker bind mount is not mistaken for an install.

Two `OptionalClient` fields exist for pi and are worth knowing before adding a client:
- `tagStyle: 'line'` — every installed file gets a trailing `layman:<hash>` version tag, normally an HTML comment. That is a **syntax error in a TypeScript file**, which pi's extension is, so those emit `// layman:<hash>` instead. `getStatus()` matches the substring and is indifferent to the wrapper.
- `getContent(options)` receives the installer options rather than nothing, so a client whose integration *embeds* configuration (pi bakes in both the server URL and the approval timeout) produces content that changes with it. That makes the content hash sensitive to those settings, so an install left pointing at an old URL reports as out of date instead of silently green.

**Installation is opt-in.** The server does not auto-install on startup. On first dashboard visit, a modal lists all detected-but-unintegrated clients with toggles (default off); the user selects which to install and clicks **Accept**. Toggled-off clients are saved as `declinedClients` in `~/.local/share/layman/layman.json` and won't be offered again until the user clicks **Install** from Settings. Install/Uninstall is also available per-client in **Settings → Connection → Harnesses**.

Setup API routes (all in `server.ts`):
- `GET /api/setup/status` — returns `SetupStatus` with per-client `declined` flags merged from config
- `POST /api/setup/install` — installs selected clients (`{ clients?: string[] }`); installs all if omitted
- `POST /api/setup/install/:client` — installs a single client, removes it from `declinedClients`
- `POST /api/setup/uninstall/:client` — uninstalls a single client
- `POST /api/setup/decline` — adds clients to `declinedClients` config (`{ clients: string[] }`)
- `POST /api/setup/undecline/:client` — removes a client from `declinedClients` without installing
