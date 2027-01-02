# Features in Depth

Deep-dives on Layman's analysis, safety, and recording features. For the view-by-view tour, see the [README](../README.md).

## Keyboard and the tab strip

- **←/→** switch to the previous/next tab in the header (no wrap-around; Dashboard and Logs then show alone). They do nothing while you are typing in a field, inside a view that uses arrows itself (Gibson 2D/3D pan and fly, lists, sliders, dividers) or while a dialog is open.
- In **Logs**, **↑/↓** move between entries (they used to be ←/→) and **Home/End** jump to the first/last.
- With every extension on, the tab strip is wider than a small window, so it scrolls sideways: swipe, mouse wheel, or the ‹ › buttons shown (with a fade) on the side that has more tabs. There is no scrollbar, the active tab is always scrolled into view, and the session picker and Settings stay put on the right.

Hidden Styx and glove network tabs (Settings → Extensions) drop out of this strip and of `←`/`→`, and their letter
shortcuts stop; the address of a hidden tab still opens and says so.

## Automated risk analysis

Layman can use an AI model to classify the risk level of each action, explain what it means in plain language, and flag anything that looks risky. Requires an API key - see [AI analysis setup](installation.md#ai-analysis-optional).

- **Auto-explain** and **auto-analysis** run in the background with configurable severity thresholds (All / Medium+ / High only) and detail level (Quick / Detailed).
- User-initiated requests jump ahead of background analysis in a priority queue.
- The Investigation panel's **Explain** tab shows the Layman's Terms explanation followed by the risk analysis; **Chat** answers follow-up questions. Both use full-session context assembled selected-item-first: the event itself, the events just before it, the session's prompts and responses up to it (newest first, so even a lone tool call knows what the user asked for), then a summary of the rest. A model selector in the panel header overrides the analysis model for all panel functions.

![Investigation panel](images/investigation.png)

**Chat** isn't limited to the selected event - ask it about the task or command in context, and it reasons across the whole session to answer.

![Investigation chat answering a session-context question](images/chat.png)

## Drift monitoring

Layman continuously monitors AI agent sessions for two kinds of drift:

- **Session goal drift** - detects when the agent strays from what you asked it to do (scope creep, phantom file references, pattern breaks).
- **Rules drift** - detects when the agent violates rules defined in your project's `CLAUDE.md` files (wrong commands, forbidden actions, convention breaks). `AGENTS.md` files are also supported for harnesses besides Claude Code.

Drift scores are EMA-smoothed (alpha 0.3) to avoid reacting to one-off spikes. Scores map to three color levels (green -> amber -> red) with configurable thresholds. At **amber** the agent gets an in-context reminder (on pi, which has no way to inject one, it is shown to you instead); at **red** Layman can pause the agent entirely and require your approval to continue. Individual drift findings can be dismissed as false positives - dismissed items are fed back into the LLM prompt so they won't be re-flagged.

![Drift monitoring](images/drift.png)

## Tool approval

For harnesses with pre-execution hooks (Claude Code, Codex, Cline), Layman can intercept tool calls before they execute and ask for your approval. Pending calls surface as callouts on the Dashboard and in Logs with **Allow / Deny / Defer** actions. Auto-approve levels (All / Medium / High / None) delegate low-risk calls automatically.

pi is the exception: it can block, but does not by default. pi's design position is that a coding agent should not impose permission popups, so Layman offers it as a per-harness choice instead of assuming it — turn on **Require approval for tool calls** on the pi row in **Settings -> Harnesses**. The change takes effect on the next tool call, with no pi restart.

![Tool approval](images/approval.png)

## Session recording, bookmarks, and search

Sessions can optionally be recorded to a local SQLite database, capturing user prompts, agent responses, permission requests, and tool calls. Recording is **opt-in**.

- **Sessions view** - bookmark folders above a newest-first **History** list, with keyboard navigation (↑/↓/Enter/Esc) and drag-to-reorder within folders.
- **Search** covers session names, working directories, and full event content. Matching sessions show match counts; inside a session, matched events are highlighted with ‹ › navigation between them.
- **Prompts view** - bookmark individual prompt/response pairs as Highlights, organized in the same folders + History structure, with a reading pane, **Open session** navigation and **delete**. A highlighted pair is also marked on the Logs minimap. In Logs and a session's transcript, an expanded row has one action bar on its first line, left of the time: **Copy** (everything the row shows, whole) and **Link** on every event, **Highlight** on a prompt or response, **Investigate**, and the speaker on a response. The body under it is unboxed text: commands and paths in blue, output in the larger monospace, errors in red.

![Sessions view](images/sessions.png)

![Prompts view](images/prompts.png)

## Stations

Every event in Logs is filed under a **station**, the kind of work it is: **You** (your prompts, and what the agent asked or showed you), **Model** (responses, reasoning, its own planning), **Memory**, **Files**, **Shell**, **Network**, **Browser**, **Agents** (subagents, and work started to run on later), **Skills** and **Guard** (Layman's own decisions: approvals, denials, permission requests, drift checks). A glyph in the station's colour sits on each row, and its tooltip names the call without its content (a file by its last two path parts, an address by its host, a command by the agent's description of it). The **Stations** chip beside Prompts, Responses and Permissions shows how many events each station has in the session and filters Logs to the ones you pick.

Every harness's tools are covered. A shell command is filed by the commands in it: Network if any reaches the network (`curl`, `ssh`, `git push`, `pnpm add`, an `rsync` to another host…), Files if it only reads, searches, moves or edits files, Shell otherwise. Claude Code's memory folder (`~/.claude/projects/…/memory/`) is always Memory; **Settings → Activity map** names more memory paths and MCP servers. Stations are worked out when shown, never stored, so they cover every recorded session, and a settings change re-files past sessions too.

## Activity map

The **Activity** tab (`A`) draws a session as a ring of its stations around the agent: the session open in the app, or the newest live one. A spoke grows wider with use, a red badge counts what failed or was refused since your last prompt, and `×3` means three calls are running there at once. A faint line traces where the agent went last; dots fly out to a station when a call starts and back when it ends, and subagents still at work circle the Agents station. The centre shows how full the context window is.

The list beside the map is the newest work, with calls in a row at one station folded into one row (`+2`); click one to open it in Investigation. **Names only** hides what was typed, read or run and shows only names (a file's last two folders, a host, a command's name), for a shared screen. Link to a session's map with `/s/<session>?view=activity`.

For a session in a glove sandbox, the sandbox's own services (web search, web fetch, GitHub, SSH…) are the stations, each spoke as wide as the traffic that really went through it, from glove's own records. A call lands on the gate its connections went through; Network shows only while some network call matched no gate. A refused connection is a red pulse and a red badge on its gate; traffic a service set off on its own (a search engine's fan-out) and connections no call claimed are hollow pulses. The frame around the map is where the traffic leaves: solid for a verified tunnel (the header says where, e.g. "exit Switzerland · vpn"), dashed when it cannot be verified, red only if a connection left outside the tunnel (a known VPN route does not count). **This turn** draws only one turn, the one of the feed row you last opened, else the latest: the gates then show what moved during it, not the whole session's totals.

## Historical session import

Layman can discover and import past sessions from JSONL transcript files that were never monitored live - Claude Code (`~/.claude/projects/`) and pi (`~/.pi/agent/sessions/`). **Settings -> Data** provides a scan dialog with per-session results, a Harness column, and an optional auto-import-on-startup flag. Existing live sessions are enriched with missing events without downgrading their live status.

pi's session files are format-version-3 JSONL *trees* (entries link by `id`/`parentId` rather than forming a flat sequence, since pi branches in place on `/fork`), so import walks from the latest-timestamp leaf back to the root and imports only that path - abandoned branches are left out rather than replayed as if they happened. Reasoning is carried through directly from pi's own `thinking` content blocks, the same clean separation the live extension gets, with no `<thinking>`-tag parsing involved.

## PII filter

All logged events are automatically scanned for personally identifiable information (email addresses, API keys, passwords, credit card numbers, JWTs - 24 categories) and redacted **before storage**. Toggle in **Settings -> Data**.

## File and URL access tracking

Layman tracks every file the agent reads or writes and every URL it fetches during a session, surfacing them in a dedicated access panel so you can see exactly what was touched.

![Access tracking](images/access.png)

## Session summary

Each session header shows an AI-generated plain-English summary of what the agent did, updated live as the session progresses and available in history. Click the summary to see previous versions and timestamps.

## Session metrics

When connected to Claude Code, sessions show live metrics: model name, context window usage (exact `ctx NN%` with a meter), cumulative session cost, token counts, lines changed, and rate-limit warnings in the account limits strip. pi reports the same metrics plus its current reasoning level.

Cost is shown only when it is non-zero. A locally hosted model has every cost field set to zero, and a permanent `$0.00` in the most prominent slot would crowd out the numbers that actually move.

## Live token streaming

Harnesses that expose a streaming hook push partial output to the dashboard as it is generated: a row pinned to the tail of the Logs stream showing the response as it is written, the model's reasoning rendered separately and de-emphasised, and a token counter that ticks during generation. When the turn finishes, the live row is replaced by the committed response.

The live count is shown as `~1.2k out` because no harness reports usage while it is still generating — it arrives with the finished message, by which point the live row is gone. The `~` marks a figure derived from the output so far; the exact numbers appear in the session metrics bar once the turn ends.

Fidelity depends on what each harness exposes. Where there is no streaming hook, there is simply no live row — nothing is stuck or empty:

| Harness | Live text | Live thinking | Live tokens |
|---|:-:|:-:|:-:|
| pi | token-level | token-level, separate stream | live estimate, exact after |
| OpenCode | token-level | `reasoning` parts | live estimate, exact after |
| Claude Code | ❌ | ❌ | post-turn counter |
| Codex | ❌ | ❌ | post-turn only |
| Cline | ❌ | ❌ | post-turn only |
| Mistral Vibe | ❌ | ❌ | post-turn only |

Two toggles in **Settings -> Stream behavior**: **Live tokens** turns the channel off entirely, and **Live thinking** drops just the reasoning stream. Both take effect on the server, so turning them off stops the data being sent rather than merely hidden. Streamed text passes through the same PII filter as recorded events.

## Multi-host sync

Run Layman on more than one machine and bring their sessions together. One instance acts as the **central** store; each other machine runs as a **remote** that keeps recording locally, exactly as a standalone install does, and **pushes** its data to central whenever it is reachable. Interruptions recover with no loss or duplicates — a dropped connection simply re-sends from where it left off, and when central's database is restored from a backup, rebuilt or started empty, each remote notices and sends its history again by itself.

Central shows every remote's sessions in **Sessions**, **Prompts** and search, each tagged with a **host chip** naming the machine it came from, and surfaces a remote's *live* session on the **Dashboard** — a read-only row with a running indicator and its last few events — within a few seconds. No approvals and no live token streams cross hosts. Bookmarks, folders and highlights sync too, and stay **read-only on any machine that did not create them** (the chip is shown, the rename/delete/drag affordances are not).

An optional **Mirror** mode on a remote pulls central's full history — every *other* host's data — so it can be browsed and searched offline. Settings → Multi-host sync carries per-host statistics (sessions, events, content size, last seen), token issuance for enrolling remotes, and the Mirror and danger-zone controls.

Set up in **Settings → Connection → Multi-host sync**. The network model is a private LAN / Tailscale / VPN with per-host bearer tokens over plain HTTP; **the dashboard itself has no authentication and must not be exposed to the public internet**. See [installation.md → Running a central instance](installation.md#running-a-central-instance) for the deployment steps.

![Multi-host sync settings](images/multi-host-sync.png)

## glove network views

When [glove](extensions/glove.md) (v3) runs a session with the **observe** grant (`observe: {}` under `extensions:` in its `glove-session.yml`), its gates record every connection the sandbox makes. With the glove extension on, Layman adds four tabs to the header, between two dividers, for any glove session that has network data: **Network**, **Map**, **Topology** and **Trace**. Without glove network data the header is unchanged. A session picker chooses the glove session (sessions registered without the observe grant are listed greyed out, and a deleted session whose export glove kept is marked "deleted · export retained"). It lists the sessions the Dashboard shows first, in the Dashboard's order, and holds its order still while it is open; opening the tabs while looking at a gloved session (in Logs, its transcript, or focused on the Dashboard) shows that session. A strip across all four tabs shows the gate's state: the route, the resolver, whether the exit is verified, and whether the rules are enforced.

- **Network**: every destination the sandbox reached, grouped by site, route or tool, with live sparklines, bytes, flow counts and what happened to each connection. The fixed groups (search fan-out, local links, refusals by glove's guard, declared services glove does not watch) are always visible. A rules panel lists what is blocked.
- **Map**: a world map of where the traffic went, from the tunnel's exit to each destination. It is drawn from a bundled map, and located only with a database file you supply (DB-IP's free "IP to City Lite" is suggested), so **nothing is looked up online**. Traffic that bypassed the tunnel is drawn in red, with a banner. Dismissed, the banner stays away for that glove session until a new host goes out untunnelled; the strip and the Network tab keep counting either way.
- **Topology**: the path the traffic takes. Each service glove declares leads through the policy wall and the route to the apparent origin and the destinations. Selecting a destination walks its path hop by hop, and marks what glove observed, only declared, or verified. Every destination has a row: with hundreds, the Destinations column scrolls on its own (wheel, scrollbar, keys), the bands slide with their rows, and "↓ 40 below · 3.1 MB" counts what is out of view. It sorts by bytes, name or last seen. Every broken path ("upstream unreachable") has a row too, in a column under the exit that scrolls the same way. Every other box (the sandbox, a service, a route, the exit, a label on the policy wall) opens in Details: a dismissable note on what it is for, what glove says about it, and its traffic (bytes by route, its busiest destinations, and for the exit every exit check).
- **Trace**: one turn at a time, each tool call the agent made above the connections it caused, e.g. a `web_fetch` above its HTTPS flow, or a search above its search engine fan-out. glove alone cannot do this: it never sees the URL inside an HTTPS connection, but the transcript Layman records does. Connections no call explains are listed as Unattributed rather than guessed.

**Time ranges.** By default the tabs show All records. Next to the session picker, a calendar icon shows or hides the range display, and the display ("All records", or the range) opens a picker: a run of the gate, a burst of activity or an agent session; a day or several from a calendar, presets such as the last hour or the last run, or exact times; or a stretch dragged on a timeline. The traffic figures on every tab are then for that range only, and a flow's bytes are the ones that moved during it; the gate's state and the rules stay the current ones, and Trace lists the turns that began in it. The range is built by the server from glove's files. For what they no longer hold it uses Layman's hourly history, in whole hours with totals by destination, and a banner under the strip says so. The range stays as you move between the four tabs, and is in the URL, so a link shows the same range. Each turn of a gloved session also has **Network for this turn** (a globe on its header in the transcript, on a highlight, and on Trace's turn bar), which opens Topology over just that turn; on Trace, dragging across the time axis makes that stretch the range.

**VPN routes.** glove calls a connection *direct* whenever it left without a tunnel glove set up itself. On a corporate session that is the design: the session's corporate egress, and any other host on the corporate network, go out over your own VPN. Layman shows those as **Direct · VPN**, not as untunnelled traffic: everything through a session's corporate egress, and any host you list. Mark a host (or its whole domain) from its details, use **On my VPN** on the Map's banner, or edit the list in Settings → Glove → **VPN domains**, where `corp.example` covers every subdomain. It changes what the views call the traffic, never the rules or what glove recorded.

**Blocking.** For a session that also has the **filter** grant (`filter: {}`), a toggle on any destination, group or rule blocks or allows it, and a kill switch cuts all traffic. Layman writes the session's rules file, the one thing it ever writes under `~/.glove`. Without the grant the toggles are read-only and say how to grant it; a grant that is removed shows as "filter access revoked". The toggle shows *pending* until glove's gate confirms it enforces the new rules, and a rules file the gate rejected puts a banner on every tab. Settings → Glove → **Allow blocking from Layman** makes all of it read-only.

**Privacy.** Layman never makes a network request based on the sandbox's traffic: no DNS, no favicons, no online geolocation. Doing so would reveal to the host's network what glove hides inside the tunnel.

**IP addresses.** The PII filter redacts IP addresses, so an agent's fetch of `http://169.254.169.254/` (cloud metadata) is recorded as `http://[REDACTED]/` and Trace cannot join it to the refusal it caused. **Settings → Glove → Show IP addresses in sandboxed sessions** leaves IP addresses unredacted in glove sessions only, from then on; everything else the filter redacts stays redacted.

**Totals survive restarts** while session recording is on, and are never sent to other hosts by multi-host sync. A glove session whose files are gone stays listed, marked "History only".

Setup, design and the rules behind each view: [extensions/glove.md → Network](extensions/glove.md#network).

![glove Network tab](images/network.png)

## Styx (Matrix views)

With **Settings → Extensions → Styx** on, Layman adds a **Matrix 2D** tab (`?view=matrix2d`) that draws the destinations a session reached as falling text: each address falls through faint glyph rain, a busier one faster, a refused one in the error colour. A glove-sandboxed session shows its real connections; any other session shows the hosts its tool calls named. A host reached now is falling within about two seconds. The same data is served at `/api/styx/v1/matrix` in the shape [styx-godot](https://github.com/Jigsaw-Studio/styx-godot) reads. Layman never looks a host up. **Gibson 2D** (`?view=gibson2d`, `G`) draws the same destinations as a city of towers, one per host, standing in blocks by domain, with the machine's own chip at the middle and connections as streaks along the streets; click a tower for its log. **Gibson 3D** (`?view=gibson3d`) is the same city in WebGL2 that you fly through, with a sky, glass towers whose faces carry text, and a tour when idle.

Setup, the feed's contract and the rules behind it: [extensions/styx.md](extensions/styx.md).

## Knowledge store (Silica)

With **Settings → Extensions → Silica** on, Layman keeps a knowledge store made from its records, in the Open Knowledge Format: a concept per session, per turn (the prompt and its final answer), per turn's interim messages and per turn's tool names. [Silica](https://github.com/castellotti/silica) checks every fact against a snapshot of its session. **Generate**, **Update** and **Remove** are in that Settings section, with progress and a line saying how far the store is behind the records. Layman's database stays the source of truth: the store can be removed and generated again to the same bytes. Questions are asked in the **Knowledge** tab (`K`), about all sessions, one or several, over any span of time: Layman brings the store up to date for the sessions asked about, Silica returns the matching facts checked against the records (and corrects any that drifted), and the model under Settings → Models, when one is set, writes an answer whose `[n]` citations open the records they came from. Beside the answer, **Checks** shows each step as it runs and each source with its state in words (Verified, Updated, Unchanged, Not verified). Questions are kept locally, each with an address (`/k/<id>`), and are also reachable through the API (`/api/knowledge/queries`).

![The Knowledge tab](images/knowledge.png)

Setup, the store's layout and the rules behind it: [extensions/silica.md](extensions/silica.md).

## Themes and appearance

Settings → Display → **Appearance** chooses how Layman looks. The choice is saved on the Layman server, so every browser using it changes together.

- **Seven themes**: Classic (the default, cool blue-grey), Ember (warm, one copper accent), Tide (cool, teal accent), Phosphor (one terminal green, mono everywhere), Contrast (black ground, AAA text), and two light ones, Paper (warm paper, umber accent) and Daylight (neutral white). Each card is drawn in its own colours.
- **Follow the OS** switches between a dark and a light theme (Classic and Daylight by default) when your system's appearance changes, without a reload.
- **Type**: the theme's own, Sans or Mono. Code is always mono.
- **Density**: Compact (the default) or Comfortable, which gives padding, margins and gaps about 30% more room. A theme sets its own corner radius and line width (Phosphor has square corners, Contrast thicker lines).
- **Motion**: Full, Reduced (nothing moves on its own, and scrolling jumps) or Off (no transitions either). If your system asks for reduced motion, Full acts as Reduced.
- **Your own colours**: any colour of the theme showing can be replaced, with a picker or a hex value, and a small sample shows the result. Colours are kept per theme, so an edit to the dark theme never reaches the light one. Colours that make text hard to read, or put the accent too close to a status colour, are listed with the measured contrast or colour distance, but still applied. Each colour resets on its own, or all at once.

The test suite checks every theme for WCAG AA contrast of its text and status colours on the main backgrounds (Classic's thinking violet is a known exception, kept from before themes), 7:1 for Contrast's text, and an accent kept clear of the status colours (the warning colour means medium risk). Export to PDF always prints in Daylight, whatever is on screen.

![Appearance settings, Classic](images/appearance.png)
![Your own colours, under Paper](images/appearance-paper.png)

## Setup wizard

First-run setup is guided by a wizard that detects installed AI clients and walks through configuration options.

![Setup wizard](images/wizard.png)
