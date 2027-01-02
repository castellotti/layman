# Development

Building, testing, and contributing to Layman.

## Prerequisites

- Node.js 22 or newer (`.nvmrc` pins 22, the image's version). The server's SQLite binding
  (`better-sqlite3` 13.x) is built on N-API and ships its prebuilt binaries inside the package
  (macOS, glibc and musl Linux, Windows; x64 and arm64), so one binary works on every Node ≥ 22.
  No compiler is needed on those platforms.
- pnpm 10 (`corepack enable && corepack prepare pnpm@10.29.3 --activate`)
- Docker **or** Podman (for container builds — see [Container engine](#container-engine) below)

## Workspace layout

pnpm workspace with three packages:

| Package | What it is |
|---|---|
| `packages/server` | Fastify HTTP + WebSocket server, SQLite storage (better-sqlite3), analysis engine, hook/command installers. Builds with tsup. |
| `packages/web` | React 18 + Vite dashboard. Zustand stores, @xyflow/react flowchart, token-based dark theme with locally-served IBM Plex Sans/Mono. |
| `packages/opencode-plugin` | Bidirectional OpenCode plugin. |

## Common tasks

```bash
make install     # pnpm install
make dev         # server + web in parallel watch mode
make build       # pnpm -r build
make test        # vitest across the workspace
make typecheck   # tsc --noEmit across the workspace
make e2e-network # browser checks of the glove network views (e2e/network/README.md)
```

To run the full suite where the SQLite binding always builds, in the image's build stage (the
glove cross-checks are skipped there, since `../glove` is not in the build context):

```bash
docker build --target build -t layman-test . && docker run --rm layman-test pnpm -r test; docker rmi layman-test
```

## Turns and addressable URLs

A **turn** is one `user_prompt`, every event it owns up to (but not including) the next
`user_prompt`, and the *last* `agent_response` in that window. The last one matters: an agent
emits several interstitial messages between tool calls, and the final one is the answer.

The rule is implemented once per package and the two must stay in sync -
`packages/server/src/turns/extract.ts` and `packages/web/src/lib/turns.ts`. `pairFor()` in
`event-pairing.ts` delegates to the client copy rather than reimplementing the semantics.

`TurnStore` reads from SQLite rather than the in-memory `EventStore`, which caps at 10,000 events
and is exceeded by long sessions; it falls back to the live store for sessions that aren't
recorded, and memoizes per session until a new event arrives.

### Duplicate prompts

Recorded history contains ~800 `user_prompt` rows that were written twice by the hook
double-registration bug (see "Hook identity" below). Extraction collapses them: a `user_prompt`
whose trimmed text matches the open turn's and arrives within `DUPLICATE_PROMPT_WINDOW_MS` (1 s)
joins that turn instead of starting a new one.

The window is derived from the data, not chosen by feel - 741 same-text pairs are under 100 ms
apart and 794 under 1 s, then there is a gap until 1 s+ where the remaining 54 live, and those are
genuine re-sends of the same text. If you change the constant, **change it in both
`extract.ts` and `turns.ts`**, or the server and client will disagree about how many turns a
session has.

Left alone, each duplicate opens a phantom empty turn that also steals the previous turn's trailing
`agent_response`, because the `Stop` hook and the next `UserPromptSubmit` land within a few
milliseconds of each other and the response sorts between the two prompt copies. The turn keeps the
*first* copy's id as its address; the duplicate stays in `eventIds`, and `extractTurn()` /
`TurnStore.getTurn()` resolve it to the surviving turn so older links still work.

To inspect the duplicates yourself with the `sqlite3` CLI:

```bash
sqlite3 ~/.local/share/layman/layman.db "
WITH p AS (
  SELECT session_id, timestamp, json_extract(data_json,'\$.prompt') AS txt,
         LAG(timestamp) OVER w AS prev_ts,
         LAG(json_extract(data_json,'\$.prompt')) OVER w AS prev_txt
  FROM recorded_events WHERE type='user_prompt'
  WINDOW w AS (PARTITION BY session_id ORDER BY timestamp, id))
SELECT count(*) FROM p WHERE prev_txt IS txt AND timestamp-prev_ts < 1000;"
```

### URL grammar

Defined in `packages/server/src/export/urls.ts`, mirrored in `packages/web/src/lib/layman-url.ts`.
A round-trip test (`parsePath(buildPath(x)) === x`) in each package guards against the copies
drifting.

```
/                                    dashboard
/s/{sessionId}                       session transcript
/s/{sessionId}/t/{promptEventId}     a turn - the primary addressable form
/s/{sessionId}/e/{eventId}           a single event
/h/{id}  /b/{id}  /f/{id}            highlight / bookmark / bookmark folder

?view=dashboard|logs|prompts|flow|sessions
?play=1        auto-speak the addressed turn (text-to-speech)
?t=<ms>        scroll to a timestamp rather than an id
```

Ids may be an unambiguous prefix of 8+ characters, so links stay readable when embedded in notes.
An ambiguous prefix returns 409 with the candidate list rather than guessing.

Deep links need the SPA fallback registered in `registerPlugins()`, which serves `index.html` for
any unmatched GET that isn't `/api/*`, `/hooks/*` or `/ws`. Without it, reloading `/s/<id>` 404s.

### Read API

```
GET /api/sessions/:sessionId/turns             turn list (text truncated at 2 KB)
GET /api/turns/:sessionId/:promptEventId       one turn; ?format=md for markdown
GET /api/sessions/:sessionId/export            ?format=md, or JSON
GET /api/resolve?id=<uuid-or-prefix>           resolve an id to its entity kind
```

The JSON export shape is deliberately the one `POST /api/bookmarks/sessions/import` accepts, so
export/import round-trips without translation. Markdown generation lives in
`packages/server/src/export/markdown.ts` and is pure and filesystem-free, so exporters can reuse
it. All generated links use the `publicUrl` config (falling back to `hookUrl`, then `host:port`) -
never hardcode `localhost` in a generated artifact.

`/api/resolve` also reports the `sessionId` an event, bookmark or highlight belongs to (and the
`promptEventId` a highlight names), because a `/b/` or `/h/` link is not navigable without it and
the client should not need two round-trips to follow one.

### Client-side routing

`packages/web/src/hooks/useLaymanRoute.ts`, called once from `App.tsx`. Inbound: on mount and on
`popstate`, `parsePath()` feeds `sessionStore.hydrateFromRoute()`. Outbound: on every store change,
`routeForState()` derives a path and writes it with `history.replaceState` (same addressed entity -
a view toggle) or `pushState` (different entity - opening a session or selecting a turn), so Back
leaves a session instead of unwinding panel toggles.

Two things are easy to break here:

- **The `applyingRoute` guard.** The outbound half must stay silent while the inbound half is
  applying. Without it the default store state (dashboard) races hydration and rewrites a deep link
  to `/` before it has loaded.
- **Round-tripping.** Anything `hydrateFromRoute` sets has to be readable back out by
  `routeForState`, or the URL decays on the first unrelated re-render. That is why
  `selectedTurnPromptEventId` and `selectedHighlightId` are store fields rather than component
  state. `packages/web/src/stores/routing.test.ts` asserts the property directly
  (`buildPath(routeForState(hydrated)) === originalPath`).

`?play=1` and `?t=` are arrival-only instructions and are never re-emitted; re-broadcasting `play`
would re-trigger speech on every state change.

Adding a new addressable thing means touching, in order: the grammar in both `urls.ts` and
`layman-url.ts` (+ their round-trip tests), `hydrateFromRoute`, `routeForState`, and a
`<CopyLinkButton route={...} />` wherever the thing is visible.

### Known: large archived transcripts block the main thread

Opening a very large recorded session (measured: 14,563 events) blocks the main thread for ~6 s. The
archived transcript renders every event unvirtualized and `expandedLogEventIds` defaults to `'all'`,
so it mounts every row with its detail body. This predates addressable URLs - clicking the session
in the sidebar does the same thing - but deep links make it easier to land on. Virtualizing the list,
or defaulting large archived sessions to collapsed, is the fix.

If you measure this, **interleave the variants within a single build**. Between-session drift on this
view is ~1 s against ~90 ms of within-session variance, so comparing two sequential builds
manufactures differences that are not real - it produced a phantom "+23% regression" once already.

## The database and why it is not in WAL mode

`~/.local/share/layman/layman.db` is a plain file on the host. In the Docker deployment it is reached
through the `${HOME}/.local/share/layman:/root/.local/share/layman` bind mount - it is **not** in a
Docker volume, so it survives `docker compose down -v`, can be backed up with `cp`, and is not
affected by Docker's VM disk. (Historically it lived in `~/.claude`; Layman copies it to the new
location on first launch and leaves the original as a backup — see `config/paths.ts`.)

It runs in `journal_mode = DELETE`. On macOS a bind mount is FUSE-backed, and WAL depends on an
mmap-coordinated `-shm` file plus correct cross-process advisory locking - which FUSE mounts do not
reliably provide. This corrupted the database once already (2026-08-05: `btreeInitPage()` error 11
on two `recorded_events` pages, three indexes with wrong entry counts).

It happened again on 2026-12-24, in DELETE mode: one journal row was missing from
`idx_sync_log_entity`. No table was affected and the cause was not established, so DELETE mode
lowers the risk but does not remove it.

Layman now looks for damage itself (`packages/server/src/db/health.ts`): `integrity_check` at startup
once a day (about 4 s for 750 MB through the bind mount), after any `SQLITE_CORRUPT*` error (at most
every ten minutes), and from Settings → Data → Recording & import → **Database check**. The last
result is in `~/.local/share/layman/db-health.json`.

- **Only indexes disagree with their tables**: it copies the file to `backups/` beside it, runs
  `REINDEX` on those indexes, checks again, and says so in a banner. The newest two of these copies
  are kept. If an index listed rows its table no longer has, those records may have been lost before
  the repair: the banner gives the number, and that copy (`…-records-missing.db`) is never deleted.
  The copies hold everything the database held: **Purge all PII** leaves them alone unless you tick
  “Also delete … in the backups folder”.
- **Anything else** (a table's pages, duplicates under a unique index, no room for the copy): it
  changes nothing and the banner says the database is damaged. **Recover…** there, and beside the check, offers
  a rebuild or a backup, as below.

**Backups** (`db/backups.ts`; Settings → Data → Recording & import → **Database backups**). While recording is
on, Layman backs the database up once a week and keeps the newest two (`databaseBackups: false` turns it off).
**Back up now** makes one that is never deleted by itself. They lie in `backups/` as `layman-<time>-scheduled.db`
and `…-manual.db`, and each takes as much room as the database.

- The copy is SQLite's online backup, a few pages at a time, so agents and the page carry on and what is recorded
  meanwhile is in it. For 750 MB, copy and check took 3 s natively and 11 s in Docker on macOS; a hook sent
  meanwhile waited 0.2 s at worst.
- Each copy is checked (`integrity_check`, in a process of its own) before it gets its name and before an older one is
  deleted. A copy that fails is thrown away and the database itself is checked. None is made while the database is
  known to be damaged.
- Weekly backups from before the database was replaced (Start empty, a restore, Undo), or before records were
  found missing, are kept until you delete them: newer ones do not hold that history.
- A backup or a restore that is cut short leaves an unfinished copy at most, which is removed at the next start,
  and by a purge that deletes the backups.

**Restore…** copies the backup, checks the copy, and puts it in the database's place in the running process. It
needs free room for that copy. The backup stays, and the database in use until then moves to
`…-before-restore.db` (`…-damaged.db` when it could not be opened), where **Undo** finds it. What was recorded after the backup is not merged in. The
recovery screen offers Restore too. On a sync **central**, the remotes send and download everything again by
themselves ([below](#a-replaced-database-and-multi-host-sync)). Its sync tokens
stay as they are now, so a revoked one stays revoked, and so does the list of other machines' sessions deleted there,
except for those the backup brings back. When the database in use cannot be opened they are as old as
the backup: revoke again what you revoked since, and give machines added since a new token. On a **remote**, central
keeps the newer events under their own ids, so after any change of the database (Undo too) Layman no longer reads
transcripts at startup there, and the pi and gloved Claude Code watchers skip what is older than the change. **Import
session history** and recording recovery's **Scan now** should not be used there.

**Rebuild** (`db/rebuild.ts`; **Recover…** in the banner, or the recovery screen) makes a new database from what can
still be read, and shows what would be kept and lost before anything changes:

1. It copies the damaged file. Layman goes on recording meanwhile.
2. A process of its own (`db/rebuild-process.ts`) reads the copy page by page (`db/salvage.ts`), pages that nothing
   leads to any more included, and takes no event whose stored JSON is broken. A row found on such a page may be
   one that was deleted: it is left out when the file's indexes do not list it, or the sync journal says it was deleted.
3. What could not be read is filled from the newest backup made since the database was last replaced: only the
   missing stretches, never a record the sync journal says was deleted, and through the PII filter when it is on. A
   deleted record can still come back when its line in the journal was lost too. The Knowledge tab's questions and
   notes and the network totals are in no journal: a deleted one can come back when their indexes are damaged as well.
4. It counts what is still missing from what the file's indexes list. When those are damaged as well it says
   “at least”, or that it cannot tell.
5. **Use the rebuilt database** stops the server, adds what was recorded since step 1, and swaps the files as Restore
   does. The damaged file moves to `…-damaged.db`, where **Undo** finds it. If something recorded since could not be
   read, **Database set aside** says how much.

It needs free room for a little over two more copies of the database. For 750 MB it took 9 s natively and 25 s in Docker
on macOS. A result nobody uses is thrown away after a day, at a stop, or by **Purge all PII**. Damaged on purpose in eleven
ways, with a recent backup, a real 750 MB database lost nothing but journal lines in ten; with its last tenth cut off it
lost 26 of 421,000 events, and a deleted session came back.

A session that lost its own row but not its events is listed again without its name and folder. After a rebuild
**Import missing sessions**, under **Database set aside**, reads from the agents' transcripts the sessions that Layman holds
nothing of. It never adds to a session that is there: the transcript's ids differ from the recorded ones, so its events
would be stored twice. It is not offered on a sync remote.

On a sync **central**, the remotes send everything again by themselves, which fills in what they still have. A rebuilt
**remote** does so too: it may have lost the lines that said what was not sent yet.

**If the damage is so bad that the database cannot be opened**, Layman serves a recovery screen on the
same address instead (`supervisor.ts`, `recovery-server.ts`). Every hook gets `{}`, which no harness
acts on, so agents carry on; nothing they do is recorded, and the screen counts it. It offers:

- **Try again**, for a file you repaired or replaced yourself.
- **Start empty**: the damaged file, with its journal, moves to `backups/layman-<time>-damaged.db` and
  Layman goes on with a new database. Settings are kept. **Undo** (Settings → Data → Recording &
  import) puts it back, and keeps the database used in between as `…-before-undo.db`, not merged.
  Layman deletes neither file by itself.
- **Rebuild from what can be read**, as above.
- **Restore a backup**, when there is one.

Start empty is not offered while the database still opens, because its history can still be read then, nor for a file
that is locked or not readable rather than damaged. Sessions
that were already running need `/layman` again afterwards, unless their harness activates by itself,
as after any restart.

On a **central** sync instance, starting empty also forgets the remotes' tokens. Give each a new one; it then sends
everything again by itself, sessions included that you had deleted on central only: that list is in the old file.

On a sync **remote**, central keeps what it has, under the ids it was recorded with. A session that goes on
after starting empty replaces its start time, name and model there, and importing history would send its events
a second time under the transcript's ids. So the automatic import stays off until an Undo, and **Import session
history** should not be used on that machine.

The recovery buttons work only on Layman's own page, opened at `localhost`, an IP address, a local name
(`mymac`, `mymac.local`), or the address in `publicUrl`, `hookUrl` or `host`: any other name could be a web site
that points it at your machine.

The change is a few renames, written first to `db-recovery.json` beside the database, so one that is
cut short is finished at the next start, before anything else touches the file (`db/swap.ts`). If you
move a database by hand, move `layman.db-journal` with it when there is one.

Rebuild does this for you. By hand, `.recover` lost nothing in August, but it leaves rows whose place in the file it
cannot tell in a table named `lost_and_found`: look there before you replace the file.

```bash
make docker-stop                                  # stop writes first
cd ~/.local/share/layman
mkdir -p layman-backup-$(date +%Y%m%d-%H%M%S)
cp -p layman.db layman.db-journal layman.db-wal layman.db-shm layman-backup-*/   # only the first always exists

sqlite3 layman.db "PRAGMA integrity_check;"       # confirm the damage
sqlite3 layman.db ".recover" | sqlite3 layman-recovered.db
sqlite3 layman-recovered.db "PRAGMA integrity_check;"          # expect: ok

# Compare before replacing. NOT INDEXED forces a table scan, which is the
# honest count - a corrupt index over-reports and looks like data loss.
sqlite3 layman.db "SELECT COUNT(id) FROM recorded_events NOT INDEXED;"
sqlite3 layman-recovered.db "SELECT COUNT(*) FROM recorded_events;"

mv layman.db layman-backup-*/layman.db.corrupt-original
mv layman-recovered.db layman.db
make docker-run
```

Then re-run the data-quality checks: `json_valid(data_json)=0`, NULL/empty required columns, events
whose `session_id` is not in `recorded_sessions`, and duplicate ids. All four should be zero.

Duplicate `user_prompt` rows are the one expected non-zero count (789 as of this writing) and are
**left in place deliberately** - see the duplicate-collapse decision in CLAUDE.md.

### A replaced database and multi-host sync

A remote keeps its place in central's journal, and central's journal goes back in time when its database is replaced.
Comparing positions would not show that for long: the journal grows past the old position, and what lies between is
skipped. So each database names its journal with a random id (`journalId` in `sync_state`), which central sends with
every answer. A restored or rebuilt database gets a new id at its next start, an empty one has its own, and Undo brings
the old one back. A remote that meets another id than the one its place is about sends its whole history again, and
downloads the mirror again. Settings → Connection → Multi-host sync says so for a week, and the log does too.

- Records that are already there are not written again, so only what was missing is written on central and passed on to
  the mirrors.
- A rebuilt remote may hold sessions from an older backup, or made again from their events without folder, name or
  model. Central keeps its own row of a session when that one is newer or is the only one with a folder.
- A remote keeps a line for each of its own deletions, and sends those again too. Central passes them on to the mirrors
  even when it has no such record, and deletes nothing that belongs to another machine. Deletions confirmed before this
  version are forgotten, and when a session was deleted and then resumed, its older events return with the backup.
- A mirror reads all of central's journal once the new snapshot is in, for the deletions, which a snapshot does not hold.
  Its old place is no help there: the new journal gives the same numbers to other lines.
  The same happens when the mirror was offline longer than central keeps its journal (`sync.logRetentionDays`): deletions
  older than that are not in the journal any more, so those records stay on the mirror.
- At the first contact under this version there is no id to compare. A remote then sends everything again if central
  confirms nothing it sent, which is so for a new database, and also once after a history sent in one go.
- As a second check, for a file put in place by hand under the same id, a remote also starts over when central confirms
  less than it did before, or is behind the remote's place. Once central has recorded enough to pass that place this no
  longer shows: use **Re-send everything** and **Re-download mirror** after such a change.
- Both sides need this version. With an older Layman on either, use those two buttons after central's database was
  replaced.
- A remote does not get its own lost records back from central.

## Text to speech

Layman speaks agent responses through a [speaches](https://github.com/speaches-ai/speaches) server.
Off by default; Settings → Data → Text to speech.

### Running speaches locally

```bash
cd ~/development/ai/speaches
docker compose -f compose.cpu.yaml up -d          # CPU image; compose.cuda.yaml for NVIDIA

# Models are not bundled. Download one before anything can speak:
curl -X POST http://localhost:8000/v1/models/speaches-ai/Kokoro-82M-v1.0-ONNX
```

Kokoro ships 54 voices. `GET /api/tts/voices` lists whatever is actually installed - never hardcode
a voice list, it depends entirely on which models the user downloaded.

Layman running in a container reaches a host-run speaches automatically: `resolveEndpoint()`
(`analysis/providers/openai-compat.ts`) rewrites `localhost` to `host.docker.internal` when it
detects it is containerised — `/.dockerenv` (Docker) or `/run/.containerenv` (Podman). Use that
helper rather than writing a second copy of the rewrite.

### Where the pieces live

| File | Role |
|---|---|
| `packages/server/src/routes/tts.ts` | proxy: `/api/tts/{speech,voices,models,test}` |
| `packages/web/src/lib/tts-text.ts` | markdown → speakable prose |
| `packages/web/src/lib/tts.ts` | `TtsPlayer`: queue, LRU blob cache, playback |
| `packages/web/src/hooks/useTTS.ts` | auto-speak, driven by the event stream |
| `packages/web/src/components/tts/` | `SpeakButton`, `TTSBar` |

### Why a proxy

speaches only installs CORS middleware when it was started with `allow_origins` (`main.py:182`), so
a browser fetch straight to it is blocked out of the box. The proxy also keeps the optional speaches
API key server-side. `tts.direct` bypasses it for users who *have* set `allow_origins`.

### Testing it

`TtsPlayer` takes a `TtsRuntime` (synthesize / createAudio / create+revokeObjectUrl). Web tests run
in node with no `Audio` and no `URL.createObjectURL`, so the tests inject a fake element whose
`ended` they fire by hand. That is what makes queue ordering, dedupe, the LRU cache, the autoplay
block and the generation guard testable at all - don't reach for the global `Audio` directly.

### Two things that surprise people

**Long turns take a while before any sound.** A 4,000-character response is several minutes of
audio, and synthesis is not instant - the transport bar sits on `◌` for 30-60 s first. That is
speaches working, not a hang. `maxChars` bounds it.

**speaches enforces speed 0.5-2.0** and returns a 422 outside that, even though the config schema
allows 0.25-4 (other backends differ). The settings slider is capped to the narrower range so the UI
cannot produce a rejected value. FastAPI's `{"detail": …}` envelope is unwrapped by
`upstreamErrorMessage()` so the panel shows the sentence rather than escaped JSON.

## Hook identity

`buildLaymanHooks()` writes `_layman: true` on each hook, but **claude-code strips unknown keys
when it rewrites `settings.json`**, so the tag does not survive and cannot be relied on for
identification. Matching on the configured `serverUrl` instead is also unsafe: when the URL
changes (port, `--hook-url`, `localhost` vs `host.docker.internal`) the old entries stop matching
and `install()` appends a *duplicate* hook set, so every event fires twice.

`isLaymanHook()` therefore matches structurally on the URL shape - any
`{origin}/hooks/{KnownLaymanEvent}` - which makes install idempotent and self-healing across URL
changes. `stripLaymanHooks()` filters individual hook entries rather than dropping whole matcher
objects, so a matcher holding both a Layman hook and a user's own hook doesn't lose the user's.

Layman installs globally; any Layman hook in a project's `.claude/settings.local.json` is a
leftover from before that and gets merged on top of the global set.
`findOrphanedProjectHooks()` / `repairOrphanedProjectHooks()` detect and remove them, scoped to a
named directory. Exposed as `layman repair-hooks` - a CLI command, because the container mounts
only `~/.claude` and friends and cannot see project directories. The
`GET /api/setup/orphaned-hooks` and `POST /api/setup/repair-hooks` routes serve native installs
and are restricted to directories Layman is actively tracking, so they can't rewrite arbitrary
paths.

## Running from source in a container

```bash
make docker-build   # $(CONTAINER_ENGINE) build -t layman .
make docker-run     # build + compose up, hooks scoped to the current directory
make docker-logs    # follow logs
make docker-stop
```

`make docker-run` points Layman at the current working directory's `.claude` folder; override with `LAYMAN_PROJECT_DIR=/path/to/project`.

The image builds on `node:22-slim`; `better-sqlite3` loads its bundled `linux-x64`/`linux-arm64` prebuild. The build stage still installs python3/make/g++ because the package's install step runs `node-gyp`, which falls back to compiling from source on a platform without a prebuild.

### Container engine

The `docker-*`, `start`, `stop`, and `update` Make targets drive whichever container
engine is installed. Both Docker and Podman expose the same `build` and `compose`
verbs, so a single detected `CONTAINER_ENGINE` variable stands in for either:

```makefile
CONTAINER_ENGINE ?= $(shell if command -v docker …; then echo docker; elif command -v podman …; then echo podman; …)
COMPOSE          ?= $(CONTAINER_ENGINE) compose
```

Docker is preferred when both are present (existing setups are unchanged); Podman is
picked up automatically otherwise. Force one explicitly:

```bash
make docker-run CONTAINER_ENGINE=podman
```

`scripts/build.sh` honours the same `CONTAINER_ENGINE` environment variable. Like
`make docker-run`, it adds the glove overlays (`docker-compose.glove.yml`, and
`docker-compose.glove-control.yml`) only when `~/.glove` (and `~/.glove/control`)
already exist, and defaults `LAYMAN_HOST_NAME` to `$(hostname)`. Both take that overlay rule
from `scripts/glove-compose.sh`, its one copy, so they cannot drift apart again. A bare
`docker compose up` does neither, so it starts Layman blind to glove sessions.

The Silica overlay (`docker-compose.silica.yml`) follows the same pattern through
`scripts/silica-compose.sh`: it is added only when Layman has written
`~/.local/share/layman/silica/silica.config.yaml` for a store inside that folder and the Silica image
exists (`make silica-build` builds `silica:local` from `SILICA_DIR`, default `../silica`). The check
runs when the recipe runs, so `make silica-build docker-run` works in one go. The script's `--token`
creates the token the two containers share (outside the `silica/` folder, which Layman's container
owns), and a failure to create it fails the target. Every `up` and `down` removes orphans, so the
`silica` container goes once the overlay no longer applies. Natively, `make silica-native` prints the
start command. The token, mounts and user: `docs/extensions/silica.md` → Running Silica.

Podman runs the same `docker-compose.yml` unchanged. Two engine differences are worth
knowing:

- **Container detection.** The server rewrites `localhost` → `host.docker.internal` for
  host-run services (analysis models, speaches) only when it detects it is containerised.
  Docker signals this with `/.dockerenv`; Podman uses `/run/.containerenv`. `resolveEndpoint()`
  (`analysis/providers/openai-compat.ts`) checks both. Podman 4.7+ provides the
  `host.docker.internal` alias too, so the rewrite target is the same for both engines.
- **Rootless Podman** maps the container's `root` to your host user, so the bind mounts
  in `docker-compose.yml` (all under `/root/...` inside the container) resolve to your
  host home directory exactly as they do under Docker.

## Frontend conventions

- **Design tokens** - colors, spacing, and type come from CSS custom properties in `packages/web/src/index.css` (`--text`, `--text-muted`, `--accent`, `--bg-selected`, `--warn`, `--error`, …). Never hardcode palette hexes in components.
- **Shared primitives** - `StatusDot`, `StateChip`, `Meter`, `RiskTag`, `FilterChip`, `SearchInput`, `LiveChip`, `JumpToLatest` live in `packages/web/src/components/primitives/`. Reuse them before writing new controls.
- **Selection semantics** - radios render as segmented controls with exactly one selection (re-click is a no-op); toggles are chips that visibly clear on second click; visual state derives from a single store value.
- Fonts are served locally via `@fontsource` - no CDN requests at runtime.

## Contributing

- Read [`CLAUDE.md`](../CLAUDE.md) - it defines project conventions and is enforced for AI-assisted contributions (Layman's own drift monitoring watches it, too).
- Run `make typecheck && make test` before opening a PR.
- Keep [`CHANGELOG.md`](../CHANGELOG.md) entries in the existing format: one bullet per change with the PR link.
- Releases are cut with `scripts/release.sh` and published as Docker images to ghcr.io via GitHub Actions.
