# Claude Code

Full hook coverage (24 event types), StatusLine metrics relay, and tool approval from the Layman UI.

Hooks are installed to `~/.claude` by the setup wizard or **Settings -> Harnesses -> Install**.

## Activating a session

Sessions are **not** recorded by default. To opt a session in:

1. Start Claude Code in any project directory:
   ```bash
   claude
   ```
2. Type `/layman` inside the Claude Code session.
3. Claude runs an activation command. From that point on, all events flow to the dashboard.

You can activate multiple sessions across different projects - they all appear in the same dashboard.

**Auto-activate:** To skip the `/layman` step, go to **Settings -> Harnesses** and toggle **Auto-activate sessions** on the Claude Code row. All new Claude Code sessions will be monitored automatically.

## Capabilities

- Tool approval/denial from the Layman UI, including blocking `PreToolUse` and `PermissionRequest` hooks that suspend the agent until you decide.
- Live session metrics via the StatusLine relay: model, context %, cost, tokens, rate limits.
- Historical import: past sessions can be imported from JSONL transcripts in `~/.claude/projects/` - see **Settings -> Data** ([details](../features.md#historical-session-import)).

## Architecture & implementation notes

> Moved here from the root `CLAUDE.md` to keep it under its size limit. This is the mechanism and
> the design rationale, not usage — the sections above are what a user needs.

### Hooks

Claude Code fires HTTP POSTs to `/hooks/:eventName`. Layman registers for 24 claude-code hook
events: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `Notification`,
`SessionStart`, `SessionEnd`, `Stop`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`,
`StopFailure`, `PreCompact`, `PostCompact`, `Elicitation`, `ElicitationResult`, `Setup`,
`ConfigChange`, `InstructionsLoaded`, `TaskCreated`, `TaskCompleted`, `TeammateIdle`,
`CwdChanged`, `FileChanged`. `PermissionDenied` (claude-code ≥ 2.1.89) and `PostModelSwitch`
(≥ 2.1.251) are registered only when a build of **2.1.101 or newer** has been seen: before 2.1.101 an
event name Claude Code did not know made it ignore the whole settings file. Layman reads the version from
the `version` Claude Code writes on every transcript line under `~/.claude/projects`
(`hooks/claude-version.ts`; it cannot run `claude` from a container), and an unknown version registers
neither. `PostModelSwitch` records a `model_change` (from, to); the transcript reader that already runs at
`Stop` records one too when an assistant message names another model (not a subagent's, not
`<synthetic>`), unless the hook already did. Steps (one assistant message each) are not events: only the
change is. A background task's end arrives as a `UserPromptSubmit` whose text is a
`<task-notification>` (observed, not documented): see "Background tasks" in `CLAUDE.md` → Activity map.
The hook handler in
`packages/server/src/hooks/handler.ts` processes each event type, calls `EventStore.add()`, and for
blocking hooks (`PreToolUse`, `PermissionRequest`) calls `PendingApprovalManager.createAndWait()`
which suspends until the user decides. Claude Code's blocking-hook timeout is 300s (configurable).

**Subagents report into their parent's session.** A subagent (the Agent tool, a background agent,
an in-process teammate) has no session of its own: its hooks carry the parent's `session_id`, plus
`agent_id` and `agent_type` naming the subagent. The handler gives such a hook a store that tags
every event it adds with `subagentId` (and the subagent's name as `data.agentType`)
(`subagentScoped` in `hooks/handler.ts`), and the Dashboard and Logs shade those rows, with a chip
(`2 Explore`) and a left bar in each subagent's own colour, so two running at once (which interleave
in the parent's session) read apart; in Logs the chip filters to that subagent. The number is
assigned once, by `EventStore`, which stamps `data.subagentN` on every event naming a subagent and
after a restart carries on from the recording (`recordedSubagentsProbe`), never by a view: each view
holds a different window of a long session and would number differently, and renumber as early
subagents left its window (`subagentLanes` in `packages/web/src/lib/subagent-lanes.ts` only reads
it, and numbers history recorded before it with the lowest numbers free). `SubagentStart` and
`SubagentStop` carry the same fields to say which subagent started or stopped; they are the
parent's markers and are not tagged. Before this, a subagent's calls were tagged only at
`SubagentStop`, by time window, which also tagged the parent's own calls whenever the two ran at
once. That window is kept for a harness that sends no `agent_id`, and skipped for every subagent
of a session once one of its hooks has carried `agent_id` (known per session, not from the
subagent's own rows: a subagent that called no tool has none, and the window would then tag the
parent's calls again). The proxy rewrites only `add`, so a handler that finds an earlier event to
update must match it by subagent as well: `PostToolUse` completes only a pending call with the same
`subagentId` (none for the parent), or a parent and a background subagent reading at once would
each complete the other's `Read`. The quiet flag (`SessionInfo.quiet`) also rides sync presence, so
a central instance holds a remote's quiet session closed as the remote does.

**`WorktreeCreate` and `WorktreeRemove` must never be registered.** They look like notifications
but are not: any hook registered for them *replaces* claude-code's own git worktree handling. A
`WorktreeCreate` hook has to create the worktree and return its path
(`hookSpecificOutput.worktreePath`), so Layman's observe-only hook made every worktree creation
fail with "hook succeeded but returned no worktree path" — including when the user told Claude not
to use the hook, since the harness, not the model, runs it. Layman runs in a container and cannot
create a worktree on the host, so it does not take them over. They are listed in
`RETIRED_HOOK_EVENTS` (`hooks/installer.ts`): `install()` strips them, `getStatus()` reports hooks
still carrying them as out of date, and `removeRetiredHooks()` removes them from
`~/.claude/settings.json` on every server start, because installation is opt-in and a user who
never reinstalls would otherwise keep the broken hook. It is given the configured hook URL, as
every other strip is: a hook installed under a `--hook-url` with a path
(`https://host/layman/hooks/WorktreeCreate`) does not match the origin-only URL pattern, and without
the URL the startup cleanup would leave it in place. A user's own worktree hooks are left alone.

### StatusLine

A separate data channel from hooks. Layman installs a relay script
(`~/.claude/hooks/layman/statusline.sh`) that receives JSON on stdin after every assistant turn
(debounced 300ms by claude-code) and POSTs it to `/hooks/StatusLine`. This carries session metrics
unavailable through hooks: cumulative cost, token counts, context window fill %, rate limits, model
info, and lines changed. The handler creates `session_metrics` events which are stored in a
dedicated per-session map (not the timeline) and displayed in the `SessionMetricsBar` component. If
the user has an existing `statusLine` command, the relay script chains to it (preserving their
status bar text).

- **`session_metrics` events fire after every assistant turn (high frequency).** They are routed to
  a dedicated `sessionMetrics: Map<sessionId, SessionMetrics>` in the Zustand store rather than the
  timeline events array, to avoid flooding the timeline. The `SessionMetricsBar` component reads
  this map.
- **StatusLine is a single slot.** Claude-code's `statusLine` config accepts exactly one command. If
  the user already has a custom statusLine, the installer composes by setting
  `LAYMAN_ORIGINAL_STATUSLINE` in the relay script and piping input to both. Uninstall restores the
  original command.
- **A partial `StatusLine` payload blanks the metrics bar.** `handleStatusLine` builds a
  `session_metrics` event from whatever arrives and the client *replaces* its map entry rather than
  merging, so posting one field clears every other. (pi's `session_info_changed` therefore sends the
  whole payload with the name substituted — see `pi.md`.) Any future partial-update source needs the
  same treatment or a merging store.

### Hook installation & identity

- **Hook identity is structural, not tagged.** `buildLaymanHooks()` writes `_layman: true`, but
  claude-code strips unknown keys when it rewrites `settings.json`, so the tag does not survive and
  cannot be relied on. `isLaymanHook()` therefore matches on URL *shape* — any
  `{origin}/hooks/{KnownLaymanEvent}` — rather than on the tag or on the configured `serverUrl`. This
  matters because matching `serverUrl` alone meant that any URL change (port, `--hook-url`,
  `localhost` vs `host.docker.internal`) stopped matching the old entries and **appended a duplicate
  hook set**, causing every event to fire twice. Structural matching makes `install()` idempotent and
  self-healing across URL changes.
- **Hook removal filters within matchers.** `stripLaymanHooks()` removes individual hook entries
  rather than dropping whole matcher objects, so a matcher holding both a Layman hook and a user's
  own hook does not take the user's hook down with it.
- **Project-level hooks are orphans.** Layman has installed globally (`~/.claude/settings.json`) since
  the multi-project change; claude-code merges any project-level `.claude/settings.local.json` hooks
  *on top of* the global set, so leftovers from before that change double every event.
  `findOrphanedProjectHooks()` / `repairOrphanedProjectHooks()` detect and remove them, scoped
  strictly to a named directory. Exposed as **`layman repair-hooks [dir] [--dry-run]`** — a CLI
  command rather than an HTTP route, because the Docker container mounts only `~/.claude` and friends
  and cannot see a project's `.claude` directory. The `GET /api/setup/orphaned-hooks` /
  `POST /api/setup/repair-hooks` routes exist for native (non-Docker) installs and are restricted to
  directories Layman is actively tracking.

### History recovery

- **A transcript is identified by the session id in its contents, not its filename**
  (`recovery.ts`, `TranscriptSource.resolveSessionId`). Claude Code writes a resume/fork transcript
  as `<new-uuid>.jsonl` but stamps every line with the *original* `sessionId`. Keying by filename
  minted a phantom session whose deterministic event ids all collided (`INSERT OR IGNORE`) with the
  original that already owned them — a 0-event row whose `MAX(timestamp)` was 0, so every subsequent
  scan re-parsed the whole file and "enriched" the same colliding events forever (reported as
  `enriched N` with 0 discovered, in a loop). `importHistoricalSessions()` now resolves each file's
  session id from its lines (`resolveSessionId`, implemented for claude-code, absent for pi whose
  filenames already match), so a resume file resolves to its real session and is skipped by the same
  `parseAfter` cutoff / live-skip that protects any already-recorded session. Two consequences worth
  keeping: the pre-loop `existingSessions` snapshot is updated after a discover so a same-scan sibling
  file (the resume and its original both present) enriches rather than re-imports; and a one-time
  `DELETE` at the start of each scan removes existing 0-event `imported` phantoms (reported as
  `removedPhantoms`) — safe because `importSession()` returns early on empty input, so a 0-event
  `imported` row can only be such a phantom.

### Under glove

A Claude Code run inside a [glove](../extensions/glove.md) sandbox cannot post hooks to Layman, so
it is watched passively instead: glove's observe grant exports its `~/.claude/projects`, and
`ClaudeCodeSessionWatcher` (`packages/server/src/claude/watcher.ts`) tails it with this harness's own
transcript parser, labelled with the glove session id. It is read-only (no approvals, no drift
blocking), its subagent tool calls are tagged `subagentId` in the parent session, and native Claude
Code is never tailed (hooks record it). Details: `docs/extensions/glove.md` → "Gloved Claude Code is
watched passively".
