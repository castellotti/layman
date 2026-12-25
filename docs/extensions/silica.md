# Silica

Layman records what AI agents do: prompts, answers and tool calls, session by session. The Silica
extension turns those records into a **knowledge store** that you can ask questions of across every
session, and that is checked fact by fact.

The checking is done by [Silica](https://github.com/castellotti/silica). Every fact in the store names
its source. Before a fact is returned, Silica compares it with that source by plain code and says how far
the check got. When the store has drifted from the source, Silica answers from the source and proposes the
correction.

The store is written in the
[Open Knowledge Format](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing)
(OKF): plain Markdown files with YAML frontmatter, one concept per file.

The extension is optional and off by default. With it off, `/api/knowledge/` answers 404.

With it on, the **Knowledge** tab (shortcut `K`, after the other tabs) asks questions of the store:
see [The Knowledge tab](#the-knowledge-tab).

## Turning it on

Go to **Settings → Extensions → Silica**. The settings are the `silica` block in
`~/.local/share/layman/layman.json`:

| Setting | Default | What it is |
|---|---|---|
| `silica.enabled` | `false` | The switch |
| `silica.url` | `http://127.0.0.1:8787/mcp` | The Silica service (`silica mcp --http`) |
| `silica.token` | empty | Its bearer token; a service on loopback needs none |
| `silica.storeDir` | empty | The store folder; empty is `<data dir>/silica/store` |
| `silica.harnesses` | `{}` | Harness → in the store; a harness not named is in |
| `silica.includeRemoteHosts` | `false` | Sessions synced from other hosts |
| `silica.facts` | `8` | Facts asked of Silica per search (1–20) |
| `silica.maxAnswerTokens` | `1200` | The answer's length (100–8000) |
| `silica.expandQueries` | `true` | Let the model turn a question into searches |
| `silica.noteDays` | `365` | How long a note stays your word, in days from its last save (1–366) |
| `silica.thoroughSessions` | `40` | The most sessions a Thorough question may read (5–100) |

`LAYMAN_SILICA_URL` and `LAYMAN_SILICA_TOKEN` set the URL and token at the lowest layer, for a Layman
container started beside a Silica service. Settings overrides them. A value that came from these variables
is never written to `layman.json`, so changing a variable takes effect.

Answers are written by the model under **Settings → Connection → Models**. There is no second model setting.

## The Silica service

Layman reaches Silica only as a service. It never loads Silica's code, which needs Node 26 or later, and it
never runs Silica's command. Layman writes the file to start the service with, beside the store, when it
generates or updates the store (so it exists after the first **Generate**):

```sh
silica mcp --http --max-output 2000000 --config ~/.local/share/layman/silica/silica.config.yaml
```

**`--max-output` is needed.** Silica cuts an answer longer than 32,000 characters by default, dropping
facts from the end of the list. A turn's whole text is one fact, and the service sends each result twice
(as data and as text), so one long recorded answer can leave a lookup with no facts at all: on a real
store, 8 facts about "theme colours" came back as none. Layman reports facts Silica cut this way in the
lookup step.

```yaml
# Written by Layman. Start Silica with: silica mcp --http --max-output 2000000 --config <this file>
stores:
  - { id: layman, path: "store" }
state: state
server: { port: 8787 }
deadlineMs: 20000
```

Two settings in this file matter:

- **`path`** is relative to the file when the store is inside `<data dir>/silica`, so the same file works
  for a Silica on the host and a Layman in Docker. Otherwise it is absolute.
- **`state: state`** keeps Silica's own state in `<data dir>/silica/state`. A deployment file without it
  makes Silica use its default state folder, whatever `SILICA_STATE_DIR` says.

Settings → Extensions → Silica says whether the service answers at the URL, whether it is new enough
(it needs scoped search, `within`, from Silica's lookup) and whether it serves Layman's store, and shows
the start command with a Copy button. **Test** asks again at once; otherwise the answer is reused for
10 seconds, because asking runs a check of the whole store (about 2 seconds on a large one).

## Running Silica

### Beside a native Layman

Install Silica (it needs Node 26 or later) and start it with the deployment file. `make silica-native`
prints the command with your real paths:

```sh
silica mcp --http --max-output 2000000 --config ~/.local/share/layman/silica/silica.config.yaml
```

It listens on `127.0.0.1:8787`, Layman's default **Service URL**, and needs no token on loopback.

### Beside Layman in Docker or Podman

No Node needed: Silica runs in a container next to Layman's, from an image you build from your
Silica checkout. Layman ships and publishes no Silica image.

```sh
make silica-build                 # from ../silica, or SILICA_DIR=/path/to/silica
# generate the store once in Settings → Extensions → Silica, then:
make docker-stop docker-run       # or make start / make update for the published image
```

`make docker-run` adds the Silica overlay (`docker-compose.silica.yml`) only when both are true:
Layman has written `~/.local/share/layman/silica/silica.config.yaml` for a store inside that folder, and
the image exists (`silica:local`, or `SILICA_IMAGE`). Otherwise it says which is missing and starts
Layman as before. With the overlay:

- **A token.** Inside its container Silica listens on all interfaces, which it refuses to do without a
  token. The Makefile creates one once in `~/.local/share/layman/silica.token` (mode 0600) and passes it
  to both containers as `LAYMAN_SILICA_TOKEN`. When that variable is set, Layman names it in the
  deployment file (`server.tokens`, the variable's name, never the token) and rewrites the file at
  startup. Silica starts only after Layman reports healthy, so it always reads the file with the token's
  name. Natively, without the variable, the file stays tokenless.
- **No published port.** Only Layman reaches Silica, on the compose network, at `http://silica:8787/mcp`.
  A **Service URL** and token you set in Settings win over the container's, and Settings says so under
  the start command. Clear them, or set the URL back to its default, to use the container's Silica.
  Settings' start command becomes `make docker-stop docker-run`, which restarts both containers.
- **The store is read-only to Silica.** It reads and checks. Layman writes, including the corrections
  Silica returns as a recipe. The whole `silica/` folder is mounted read-only (Generate replaces the
  store by renaming a new folder into place, and a mount of the store itself would go on showing the
  old one), with `silica/state/` mounted writable over it for Silica's own files.
- Silica's own hardening: a read-only root file system, no capabilities, no new privileges and a tmpfs
  for `/tmp`. It runs as the same user as Layman's container, which writes the folder (Generate makes the
  store readable by its owner only, and Layman makes `state/`): root under rootful Docker, as Layman's own
  container is, and your user under Docker Desktop and rootless Docker or Podman. With every capability
  dropped, it cannot read or write past those files' permissions.

A store in a folder of your choice outside `silica/` is not mounted. Run Silica natively for it
(`make silica-native`, which also says what to do when the file still names the container's token).

## The store

The store folder is `<data dir>/silica/store` by default, which is `~/.local/share/layman/silica/store`.
Set **Store folder** to use another. For a Layman in Docker, leave the default: the data folder is the only
one that both the container and a Silica on the host can see.

```
<data dir>/silica/
  silica.config.yaml        the deployment file (Layman writes it)
  state/                    Silica's state (Silica writes it)
  store/                    the OKF bundle, which is also the Silica store
    index.md                okf_version "0.2"; lists the folders below
    .silica/config.yaml     the store's policy for Silica
    .layman/manifest.json   Layman's bookkeeping (Silica never reads it)
    sessions/<sid>.md       type: Session
    turns/<sid>/<pid>.md    type: Turn           a turn's prompt and final answer
    interim/<sid>/<pid>.md  type: Turn messages  the agent's other messages in that turn
    tools/<sid>/<pid>.md    type: Turn tools     the tools the turn called, names only
    snapshots/<sid>.json    the source every fact of the session is checked against
    notes/<id>.md           type: Note           a note you taught the tab (only when you have notes)
```

### A note in the store

Each note (see "Notes") is one concept, `notes/<id>.md`:

```yaml
---
type: Note
title: "The machines on the network are the sessions under ~/infra/."
tags: ["note", "machines", "network", "sessions", "infra"]
layman: { note: "<note id>", query: "<question id>" }
sources:
  - { id: said, resource: "http://localhost:8880/k/<question id>", title: "Said in this conversation" }
x-silica:
  v: 1
  sources:
    said: { kind: attested }
  facts:
    - { id: note, at: { body: true }, source: said, mode: attested, attest: { by: "human:layman-user", at: "2026-12-01T09:30:15Z", expires: "2027-12-01T09:30:15Z" } }
---

The machines on the network are the sessions under ~/infra/.
```

- The title is the note's first line, cut at 80 characters. The tags are `note` and the title's words
  that are not common words, at most 8 in all, in Silica's tag form.
- Its one fact is **attested**: Silica reports it as a person's word until `expires` (`at` plus
  `silica.noteDays`) and as unverified once it has lapsed, and never checks it against a source. That
  needs a source of kind `attested`; the store's policy allows no other source, and needs no change for it.
- The source's resource is where it was said: the conversation (`/k/<id>`), or Layman's address for a note
  written in Settings. It is provenance; Silica never fetches it.
- `by` is always `human:layman-user`, never a name or an address.

### Names in the store

- `<sid>` is the session id and `<pid>` the turn's prompt event id.
- Each id is used as it is when it is plain lower-case `[a-z0-9._-]`.
- Any other id gets `_` for each odd character, plus a short hash, so two ids never share a file:
  - capitals count as odd, because macOS and Windows disks ignore case;
  - so does a leading `.`;
  - so does the name `index`.

### What a turn is

A **turn** is a prompt and the agent's final answer, by Layman's turn rule. A finished background task
reported as a prompt opens no turn, and a prompt recorded twice counts once. A session with no prompt
is not in the store.

### Sources

Each fact's source is a **snapshot**: a JSON export of its session that Layman writes into the store.
Silica's fetcher refuses http and non-public hosts, so Layman's own API cannot be the source.

### A turn concept

```markdown
---
type: Turn
title: "How often should I water tomato plants in July?"
description: "pi · garden · turn 3 of session Garden notes"
resource: "http://localhost:8880/s/<session id>/t/<prompt event id>"
tags: ["pi", "garden"]
timestamp: "2026-11-02T09:31:10.000Z"
layman: { session: "<session id>", turn: "<prompt event id>", n: 3 }
sources:
  - { id: record, resource: "snapshots/<sid>.json", title: "Layman's record of this session" }
x-silica:
  v: 1
  sources:
    record: { kind: file, path: "snapshots/<sid>.json" }
  facts:
    - { id: turn, at: { body: true }, source: record, mode: derived, extract: { kind: json-pointer, pointer: "/turns/<prompt event id>/text" } }
---

## Prompt

How often should I water tomato plants in July?

## Response

Deeply, two to three times a week…
```

The body is the snapshot's `text` byte for byte, so `silica verify` re-derives it exactly.

A session concept holds six facts as frontmatter fields: `harness`, `project`, `folder`, `started`,
`last_active` (fact id `last-active`) and `turns`. These are what drift as a session goes on.

### Folders

`folder` is the session's working folder relative to the home folder of the host that recorded it, written
`~/infra/alpha`. A folder outside home is kept as recorded (with `/` as the separator), and the home folder
itself, or an unknown one, is empty. The home folder's own path is never written into the store: a path that
starts like one (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, in any case, but not `/Users/Shared`)
becomes `~`, the same rule as the PII filter, which already gives most records that form. So does what the
filter leaves of a home folder whose name holds a space (`~ Lee/…`, since its rule stops at a space) and a
shell's `~name`. `project` is the folder's last part.

The folder's names, every part but `~` and a drive letter (at most the last 8), are also **tags** on the
session and on each of its turns' concepts, after its harness, project and host and without repeating them.
Silica weighs tags twice the text, so **naming a folder in a question reaches the sessions run under it**:
"what do the sessions under ~/infra say about each machine?" finds the turns of `~/infra/alpha` and
`~/infra/beta`, which a store holding only the last part (`alpha`, `beta`) could not.

A glove sandbox records its working folder as `/work`, glove's mount inside the sandbox, and that is what
the store holds for a gloved session: the folder on the host is known only to glove's registry, which is not
one of Layman's records.

### The format

The manifest records the format the store was written in. A Layman that writes the store differently (this
one added `folder` and the folder tags) counts every session as behind a store written by an earlier one,
and Settings says "written by an earlier Layman: Update rewrites it". Questions still work meanwhile:
a question refreshes only the sessions whose records moved, as always, writing their snapshots and new
turns in the new format while the concepts already there keep the old one until Update.

### Silica's warnings

`silica check-store` reports no errors on a store Layman made. It may warn `duplicate-heading` where a
recorded answer repeats one of its own headings, such as two `## Summary` sections. That warning matters
only to a fact that points at a section; Layman's facts use the whole body.

## Generate, Update, Remove

**Layman's database is the source of truth.** The store is made from it, can be removed and generated
again to the same bytes, and nothing is ever read from it back into Layman's records.

- **Generate** writes the whole store.
  - It writes into a temporary folder beside the store and moves it into place at the end, so a failed
    run leaves no half store.
  - Over an existing store, the old one is put back if the new one cannot be moved in.
  - It takes an empty folder or an existing Layman store. A folder that holds anything else is refused
    and left alone.
- **Update** makes the store match the records. It renders every session that goes in and writes only the
  files whose bytes differ. It also:
  - adds new sessions and turns;
  - removes the files of sessions that are gone or switched off;
  - puts back any file Silica corrected (a correction adds a `verified` entry).

  With nothing changed it writes nothing.
- **Remove** deletes the store folder, and only one that holds `.layman/manifest.json`. Your records and
  Silica's state are untouched, and so are your notes: they are in the database, and the next Generate
  writes them again.

Generate and Update write every note; Update also removes the files of notes deleted since. A question
does too, before it searches (see "How a question is answered"), so a note saved a moment ago is used at
once. Saving a note never writes the store itself.

The settings never let these touch Silica's own files. A store folder that is Layman's `silica` folder,
holds it, or lies inside Silica's `state/` is refused.

Only one operation runs at a time. Settings shows its progress ("412 of 1,259 sessions"), then a state line
such as "906 sessions · 5,902 turns · 2 notes · 88 MB · generated 12 Dec 14:02 · 3 sessions behind". Notes
added, changed or deleted since the store was written are named apart ("1 note to write at the next
question"), as are all of them when `silica.noteDays` or the public URL changed.

A session is **behind** when its records no longer match what the store was made from. That happens when:

- it gained events;
- it was renamed;
- its host was renamed;
- it is gone or switched off;
- Layman's public URL changed (every concept holds its address);
- the store was written by an earlier Layman (every session, once: see "The format").

For scale, Generate on a database of 1,264 sessions took about 11 seconds. It produced 906 sessions with
turns (5,902 turns, 18,821 files, 88 MB), and `silica verify --all` re-derived all 19,185 facts.

## How a question is answered

A question is asked about a **scope**: all sessions or some, all time or a range, and whether to search
the turns' interim messages and tool names as well as the turns. It goes through five steps:

1. **Prepare** (Layman). The sessions in scope whose records are newer than the store, or that the store
   does not hold yet, get their snapshot rewritten and their new turns added, with the index files and
   the manifest: at most 200 sessions per question, newest first (the rest are reported; **Update** in
   Settings catches them up). The settings used are those the store was made with: a change of
   harnesses or hosts takes effect at the next Update. **An existing concept file is never rewritten here.** Finding that one no
   longer matches its source is Silica's work, and the point of asking it. Settings counts a session
   refreshed this way as behind until the next Update, which makes every file canonical again. The
   notes are brought up to date too, whatever the scope: a changed note's file is written again and a
   deleted note's removed (notes are always Layman's own text, so this is no correction to hide). With no
   store the question is refused: generate the store first.
2. **Plan** (the model, only when one is set and `silica.expandQueries` is on). Before it, Layman asks
   Silica for its tools (`tools/list`, milliseconds): a service that is down, or too old to take `within`,
   fails the question here, before the model is asked anything. Then, with or without a model, it looks
   up **your notes** with the question (at most 3, from `notes/` only, whatever sessions the scope names:
   a note is your standing word; a scope with no turns searches nothing, notes included), so a note that
   says what a name means can shape the searches. The model then turns the question into up
   to three keyword searches, given the notes found; the question itself is always the first. It may use 1,000 tokens, because a
   model that reasons before it answers spends most of a smaller allowance thinking and returns nothing. A
   reply that is not the expected JSON falls back to the question as asked.
3. **Lookup** (Silica). Each search is a `silica_lookup` confined to the scope with `within` (the turn
   folders, or single turns when a time range cuts a session), one search at a time. A Silica whose
   `silica_lookup` takes `queries` (several searches in one call; its tool list says so, and Layman
   reads that from the same `tools/list` it already asks) gets every search in **one call for the
   turns and one for the sessions**, under one hold of Silica's state, instead of two calls per search.
   That is faster and finds the same facts in the same order: Silica merges the searches round-robin
   by rank, the first occurrence of a fact winning, as Layman merges separate calls. An older Silica
   gets one call per search, as before; nothing needs setting either way. Silica ranks the
   facts and checks each against its source before returning it. The session concepts are searched
   **separately**, at most 3 facts per question, listed after the turns: they hold small fields (harness,
   project, turn count, dates) and a session whose name matches the question would otherwise fill every
   slot with them. A Silica without `within` is refused (in the check before the plan) rather than
   searched unconfined.
4. **Repair** (Layman). When Silica found a concept out of date, it answered from the source and returned
   the corrected file. Layman writes it, only when its path is an existing concept file inside the store
   (no `..`, no link out, no new file, under 2 MB, starting with frontmatter), atomically. Anything else is
   refused and reported.
5. **Answer** (the model, only when one is set and a fact was found). The model is given the question and
   the numbered facts, each cut at 6,000 characters and all at 60,000, and told to use only them and to
   cite them as `[n]`. Facts Silica could not verify are marked so. Your notes come first, marked as your
   own word, not checked against a record: the model follows a note that defines or corrects something
   and says where an answer rests on one. When your latest message states such a thing, the model may end
   its answer with one proposed note (see **Remember this?** below); it is taken off the answer, and never
   saved without your click.

Without a model the result is the checked facts themselves. A failed plan or answer leaves the facts
standing; a failed prepare or lookup fails the question, with the reason (for an unreachable service, its
address and the command that starts it).

### Follow-ups and asking again

A question can be followed up: the reply is an **exchange** in the same **conversation** (a thread of at
most 20). A follow-up runs the same five steps, with two additions:

- **The conversation so far** goes to the plan and answer steps: the last 6 exchanges it follows, oldest
  first, each answer cut at 2,000 characters. The plan is told to search for the **latest** question and to
  use the earlier ones only to resolve what it refers to ("and on beta?"). The answer is told that earlier
  answers are not records, are never cited, and that the latest question may correct or redefine
  something said before, in which case the correction wins ("treat the sessions under `~/infra/` as the
  machines").
- **The facts the previous answer cited** that lie in the follow-up's own scope (at most 4, and never more
  than the fact limit) are checked again with `silica_verify` and listed after the new lookups' facts,
  taking the last turn places so the limit holds, with the verdict just given. One the new lookups found
  anyway keeps its place among them and is not checked twice; one the store no longer has is dropped; a
  failed check carries none and the lookup step says so.

**Ask again with another model** answers an exchange's question again from **its facts as they were
checked**, verdicts and check times unchanged: only the answer step runs, and Silica is not called. The
two answers are then comparable (the same records, another writer), and nothing is checked twice. It is a
new exchange in the same conversation, and needs a model and at least one fact.

A question, a follow-up or an answer asked again can name a model (`model`); empty is Settings → Models'.

### Thorough

An ordinary question is answered from the best facts across every session in its scope: at most
`silica.facts` turn facts (8 by default) and 3 session facts, however many sessions the scope holds.
That is right for "how did we fix the build?" and too little for "list every machine and what runs on
it", whose answer is spread over every session. **Thorough** (the switch in the scope bar) reads each
session in the scope in turn instead:

1. Prepare, your notes and the plan run as usual.
2. **Lookup**, one session at a time, newest first: the session's 3 best turn facts for the searches,
   confined to that session's turns, and its best session fact only when its turns found any. A session
   with nothing relevant is left out. The lookup line says how far it has got (`12 of 40 sessions read`)
   and then `40 sessions read, 23 with facts · 92 facts · 90 verified`. At most 200 facts in all: a
   scope past about 50 sessions with relevant turns can reach that first, and the line then says how
   many sessions were not read (`stopped at 200 facts: 12 sessions not read`).
3. Repair, as usual.
4. **Answer in parts.** The records, grouped by session and numbered once for the whole question, are
   cut into batches that fit one prompt (60,000 characters; a session is split only when it alone does
   not fit). Each batch is answered alone: what those records say about the question, in the format it
   asks for, citing them, and nothing about records it was not shown (a part with nothing relevant
   says so and is left out). A last call is given the parts' answers, not the records (parts too long
   for one call together are combined in twos or more first, so that call stays the size of a batch), and writes the
   answer in the format asked for, keeping the citations as the parts gave them, so `[17]` in the
   answer is fact 17 in the Checks pane whichever part found it. Your notes and, in a follow-up, the
   conversation so far go to every part and to the last call. When the records fit one prompt, the
   ordinary answer step runs instead. The answer line says `4 parts combined`; tokens and time are the
   calls' sums.

It costs a lookup (or two) per session and a model call per batch, plus one: on a local model, minutes
rather than seconds. A Thorough question whose scope reaches more sessions with turns than
`silica.thoroughSessions` (40 by default, 5 to 100) is refused, and the question box says so before you
ask: narrow the scope with **In folder** or the time range. Thorough is kept with the question's
scope, so a follow-up asked with it on is Thorough too, and **Ask again with** a model answers a
Thorough exchange in parts again, from the same facts. **Ask again across all sessions** under a Thorough answer asks
the ordinary way, and says so: every session is past Thorough's limit on any real store.

### What the checks mean

Each fact comes back with Silica's verdict, which the Knowledge tab shows as a chip: a glyph and a word
in a colour of the theme, so the colour is never the only sign.

| Silica says | Shown as | Meaning |
|---|---|---|
| `re-derived`, no correction | ✓ **Verified** (green) | The fact matches Layman's record now |
| `re-derived`, with a correction Layman wrote | ◆ **Updated** (blue) | The store was out of date; Silica answered from the record and the file was corrected |
| `unchanged` | = **Unchanged** (green) | Not changed since it was last checked |
| `terms-present` | ≈ **Not verified** (amber) | The record changed; only the fact's words were found in it |
| `unverified`, or a level Layman does not know | ! **Not verified** (amber) | Silica could not check it; the row says why in words (for example "The record says something else now") |
| `unverified` with the problem `not-covered` | – **Not in the store** (grey) | The store does not cover it |
| `attested` | ✎ **Your note** (accent) | Something you told Layman, valid until its date; not checked against a record |
| a note no longer `attested` | ⌛ **Note expired** (amber) | Your note's time has passed; renew it in Settings |

A correction Silica proposed but Layman refused (see Repair above) leaves the fact **Verified**: Silica
still answered from the record, and the Repair step says what was refused.

A check shows that the store matches **Layman's record**, not that the record is true: an assistant's
answer is checked against what the assistant said, which may have been wrong. Silica's own
[limitations](https://github.com/castellotti/silica/blob/main/docs/limitations.md) say more.

### Kept questions

Every question is kept, with its scope, steps, facts and answer, in Layman's database (the
`knowledge_queries` table), at most 500, the oldest going first, with its conversation (`threadId`, the
first question's id), the exchange it follows (`parentId`), the exchange it answered again
(`reanswerOf`) and the model asked for (`modelChoice`). An exchange can be deleted alone (a follow-up
of a deleted one then starts its conversation's history), or with its whole conversation. They are **local**: never synced to
another host, as they say what one person asked. Each has an address, `/k/<id>`, which opens it in the Knowledge tab and which `/api/resolve` knows, and can be deleted. A
question that was running when Layman stopped is marked failed at the next start.

### Notes

A **note** is something you taught the tab that should hold for later questions: a definition ("the
machines on the network are the sessions under `~/infra/`"), a correction ("beta was retired in March"),
or a fact. It is your word, not a record, and it is labelled so.

Notes are kept in Layman's database (the `knowledge_notes` table), at most 500 of at most 1,000 characters
each, through the PII filter as a question is. A note made in a conversation names the exchange it was
made in (`queryId`), so it links back to it; once that exchange is deleted (alone, with its conversation,
or as one of the oldest past 500), the note stays and its `queryId` becomes null. They are **local**: never synced to another host, as they say
what one person believes. Each lasts `silica.noteDays` (default 365, at most 366) from its last save: an
edit, or **Renew**, starts that time again.

Why the database and not the store: the store is a function of Layman's records and settings. Generate
replaces its folder, Remove deletes it, and Update rewrites every file Layman writes that differs. A fact
that lived only in the store would be lost by Generate or Remove and could never be made again, and one
written into a session's concept would be overwritten by Update. So a note is a record (with the
conversation it came from), and the store holds a rendering of it, which Silica reports as a person's word
with an end date, never as checked against a source.

Every question is given the notes that match it (at most 3), whatever sessions it asks about (a scope with
no turns searches nothing), and the Checks pane lists
them first as **Your note** (✎, with its end date and a link to the conversation it was said in), or **Note
expired** (⌛) once its time has passed: renew it in Settings to have it taken as your word again. A follow-up
does not carry the notes its parent cited (it looks them up again), and an answer asked again proposes no
note: the proposal belongs to the exchange that first answered the question. The lookup
step says how many notes it found ("2 notes of yours"); they are not counted among the facts.

**Remember this?** When an answer proposes a note, a card under it shows the note, which you can edit, with
**Remember** (saved as a note linked to that exchange) and **Dismiss**. Either is kept with the exchange, so
the card does not come back, in this tab or another. It is not printed.

**Settings → Extensions → Silica → Notes** lists every note with when it was saved and until when it holds,
a link to its conversation, and **Edit**, **Renew** and **Delete**, then a field to add one, and **Notes last
(days)** (`silica.noteDays`).

### What is sent where

- To the **Silica service** (`silica.url`): the search queries, the scope as folder names, and nothing
  else. Silica reads the store from disk.
- To the **model** (Settings → Models, or the one chosen for the question), when one is set: the question
  (to plan searches), and the question with the facts found (to answer); for a follow-up, the conversation's
  earlier questions and answers too; and the notes found for the question, to both. The facts are recorded text, already through the PII filter
  when they were recorded; the question goes through the same filter before it is kept or sent.

## The Knowledge tab

The tab is listed after the other tabs while the extension is on (shortcut `K`). With it off there is no
tab and no shortcut, and an address that names it (`?view=knowledge`, `/k/<id>`) says Silica is off and
offers Settings, rather than sending you elsewhere.

![The Knowledge tab: an answer across sessions, its checks, and a source opened](../images/knowledge.png)

It is one screen in three bands:

- **The scope**, one row. *Sessions*: **All sessions** unless you choose otherwise here (or **This
  session**, the one chosen in the header, as a shortcut). The choice is the tab's own: the header's
  session does not change it, and it does not change the header or the other tabs, so what a question
  covers is always what this button says. The chooser lists the recorded sessions with a search and a
  row of harness filters, the scope's own sessions ticked. **In folder** narrows the list to the sessions
  run in a folder or under it: it suggests every folder the sessions ran in and each folder above them,
  written as the store writes them (`~/infra`, `~/infra/alpha`, see "Folders"), with how many sessions
  each holds; type to narrow the suggestions, choose one to filter, ✕ to clear. A folder matches on whole
  names, so `~/infra` holds `~/infra/alpha` but not `~/infrastructure`. **Select all** ticks every
  session the search, the harness filter and the folder show (also those past the 200 drawn), **Clear**
  unticks all, and **Use these** uses only the sessions that are ticked **and shown**: a ticked session
  the filters hide is not used, and the footer says how many are hidden that way. A folder is a way to
  choose sessions, not a scope of its own: the question is asked of (and keeps) the sessions it gave,
  so a session started in that folder later is not added. Ticking every recorded session is All sessions. *Time*: the network tabs' range picker. For one session that glove sandboxed it
  offers that session's runs, bursts and agent sessions as well as the calendar; otherwise the calendar
  alone. *Also search*: **Messages** (what the agent wrote between tool calls) and **Tool names** (the
  names of the tools each turn used), both off by default. **Thorough** reads each session in the scope in
  turn and answers in parts (see Thorough above), off by default; the question box says when the scope
  is too large for it. On the right: what the scope holds
  (`214 turns in 12 sessions`), whether the store is in step with the records (`3 sessions behind` is a
  button to Settings; a question brings the sessions it asks about up to date first), whether Silica
  answers, and a button that asks it again.
- **The question**: one field, Enter asks, and beside it in muted text what it will cover (`Asking: All
  sessions · all time · with messages`), updated as the scope changes. It always starts a **new
  conversation** (it reads "New question" while one is shown; a follow-up is asked under the last answer).
  It is disabled, with the reason as its placeholder, while
  the store's state is being read, there is no store, Silica does not answer, or the scope holds no turn. **History** lists the kept
  conversations, the latest asked in first (the first question, `· 3 exchanges`, when the latest was asked, the scope in
  words, how the latest ended), each with Delete (the whole conversation); opening one shows its latest exchange, and
  **Delete all** asks first. ↑/↓ move in the list.
- **The conversation and its checks**, side by side (stacked when the tab is narrower than 900 px). The
  conversation is each exchange in turn, its question and answer, and its scope in words where it differs
  from the one before. **Pressing a question selects its exchange** (a bar marks it): the Checks pane then
  shows that exchange's steps and sources, and pressing a citation of another exchange selects that one
  and opens the source. After the last answer: **Ask again with** a model and ↻, which answers the same
  question again from the same checked facts (see "Follow-ups and asking again"; its line reads
  "Re-answered with <model> from the same facts", and its other steps "reused from the earlier answer"),
  then **Ask a follow-up…** with its own model (Settings' model unless the conversation chose another),
  asked of the scope the scope bar shows then (it is written under the box), and disabled while the last
  answer is still being written. Each answer
  is the model's, in Markdown, in the format the question asks for (a
  list, a table, steps) also when the records answer only part of it: that part is answered, then what
  the records do not cover is said. Under a question asked of some sessions (answered or not), **Ask again
  across all sessions** asks the same question, with the same time range and switches, of every session (a new kept
  question); each `[n]` is a button that lights its
  source when pointed at and opens it when pressed. Below it, the model, the tokens and the time. Copy
  takes the question, the answer and the cited sources' names (as listed, with the session's name for a
  session's fact) and addresses; the speaker reads the
  answer aloud (with text to speech on); the link button copies the question's address. With no model
  set, the tab says so and the checked records are the result. **Checks** lists the five steps as they
  run (a step that did not run says why: no model set, nothing to search, not reached), then
  **Sources**: the cited ones first, then the rest under "Not cited". A turn is named by its prompt's
  first line, and when that is a short reply ("y", "go on") by the start of the answer after it
  (`y → Done. Both cards are updated.`); a session's fact by its field and value (`Project: ha-plant-control`,
  `Turns: 39`), since the session's name is on the line below. A source opens to its text (wrapped; a
  session's fact has none beyond its label),
  Silica's sentence about the check, the snapshot it was checked against and its revision, and **Open
  turn** (a session's fact opens the session).

  ![A source the store had wrong: Updated, and the file corrected](../images/knowledge-updated.png)

  A source whose concept no longer matched its session reads **Updated**: Silica answered from Layman's
  record, the lookup line counts it (`5 facts · 5 verified · 1 updated`) and the repair line says
  `1 file corrected`. Above, the concept was edited by hand to say 77°F; the answer says 78°F, as recorded.

When the store does not exist, the tab offers to generate it (in Settings); when the folder holds
something else, it says so; when Silica does not answer, it gives the address tried and the command that
starts it, with Copy, and keeps showing the scope's counts.

Addresses:

| Address | Opens |
|---|---|
| `/?view=knowledge` | The tab, on the sessions last chosen in it (all sessions in a new window) |
| `/s/<session id>?view=knowledge` | Older links: the tab on that one session (the address then reads `/?view=knowledge`) |
| `…&from=<iso>&to=<iso or now>` | …with a time range, written as the network tabs write it |
| `/k/<question id>` | A kept question, in its conversation, selected (an 8-character prefix of its id works) |

Opening a question is a new history entry, and so is each new exchange (a follow-up, an answer asked
again); selecting another exchange of the conversation shown, or changing the scope, is not, so Back
leaves the question rather than stepping through selections and scope changes. The sessions chosen and the two switches are kept while you are
away from the tab, but are not part of the address: a kept question's own scope is in its record.

Print (Export to PDF) gives the whole conversation, the selected exchange's checks and every source
opened in full; the follow-up box and the buttons are not printed.

## Activity: who used Silica

**Query | Activity**, at the left of the question's row, switches the tab to a list of every Silica action
Layman knows of in the scope (the same sessions and time range), newest first:

![Activity: the tab's own questions and the sessions' own Silica calls](../images/knowledge-activity.png)

| Column | |
|---|---|
| When | When it was asked or called |
| Actor | **Layman**, for a question asked in this tab; otherwise the session whose agent called Silica, by its name and harness |
| Action | `question`, or what the session's agent did: `lookup`, `verify`, `submit`, `status`, or a `silica` command (`check-store`, `mcp`…) |
| What | The question; a lookup's query, a verify's fact keys, a submit's target. Never what Silica answered |
| Result | A question's records by their state (`8 records · 7 verified · 1 updated`), or how it failed; a call's own result as recorded: `ok`, `failed`, `denied` (by you, or by a drift block), or `no result recorded` |

A question opens here; a session's call opens in Logs, and Back returns to the list. In **All sessions**
over all time every question is listed; in a narrower scope, those whose own scope overlaps it (a
question about all sessions overlaps every session, and one with no time range every range).

There are two Silicas here, and they cannot be confused:

- **Layman's** (this tab) never appears in a session. Layman asks the Silica service and the model
  itself, through no harness, and keeps the question in its own table. It is listed as **Layman**.
- **A session's** is Silica's own plugin or extension inside a monitored session. Its calls are that
  session's tool calls, recognised by their names when they are read (nothing is stored, so all history
  is covered):

  | Recorded as | Where from | How sure |
  |---|---|---|
  | `mcp__plugin_silica_silica__silica_lookup` (and `…silica-remote__…`) | Silica's Claude Code plugin, local or remote server | As sure as the harness's own naming: the server's name is part of the tool's |
  | `mcp__silica__silica_lookup` | A server added by hand (`claude mcp add silica …`), or Pi's extension in its remote mode | The same |
  | `silica_silica_lookup`, or Cline's `McpTool` naming server `silica` | A server named `silica` in Mistral Vibe or OpenCode (`<server>_<tool>`), or in Cline | The same |
  | `silica_lookup`, `silica_verify`, `silica_submit`, `silica_status` | Pi's extension | Only these four names are taken as Silica's |
  | A shell command that runs `silica` (`silica lookup …`, `npx silica …`, `pnpm dlx silica …`, `node …/silica.mjs …`) | Any harness's shell tool | A reading of the command line, not proof. `echo silica` or a path holding the word is not a call |

  Such a call also wears a small **Silica** chip on its Logs row and its row in the Activity tab's feed
  (while the extension is on), whose tip names the action.

What is not listed: **lookups the Silica plugin makes by itself before a prompt** (its
`UserPromptSubmit` hook) and its end-of-turn check. Another plugin's hooks do not reach Layman's, and
Layman does not read them from transcripts; they show only when the agent then calls a Silica tool.

Once a session has used Silica, its turns, with what Silica told it, are records like any other and go
into the store at the next Update.

## Inside your sessions

The store Layman keeps can also be searched from inside a monitored Claude Code or Pi session, by
Silica's own plugin (Claude Code) or extension (Pi). The agent then looks facts up in your past sessions
itself, each checked against Layman's record as in the tab. **Layman installs nothing for this**: the
steps are Silica's own, and Settings → Extensions → Silica → **Inside your sessions** shows them with
your paths filled in, each with Copy.

**Claude Code.** In a checkout of [Silica](https://github.com/castellotti/silica) (Node 26 or later),
build the plugin and install it with its `store_path` setting pointed at the store:

```sh
npm ci && npm run build:plugin
claude plugin marketplace add ./
claude plugin install silica@silica --config store_path=$HOME/.local/share/layman/silica/store
```

(`/plugin configure silica@silica` changes the setting later.) The plugin's tools are recorded as
`mcp__plugin_silica_silica__silica_lookup` and so on. Its results are cut at Silica's default of 32,000
characters and the plugin has no setting for it, so a lookup that meets a very long recorded answer may
come back with fewer facts (Layman's own service runs with `--max-output` for this reason).

**Pi.** In the same checkout, build the extension and run Pi with it, and name Layman's deployment file
and its store in `~/.pi/agent/silica.json`:

```sh
npm ci && npm run build:pi
pi -e packages/pi-extension/dist/extension.mjs
```

```json
{
  "store": "layman",
  "config": "/home/you/.local/share/layman/silica/silica.config.yaml",
  "maxOutput": 1000000
}
```

`config` must be absolute: Pi reads a relative one from its own folder and does not expand `~`. Settings
writes it out in full, as your host names it (also when Layman runs in Docker, where a store kept outside
the data folder is also named by its host path inside the file). `maxOutput` is Pi's ceiling: Silica's
default of 32,000 characters drops every fact of a lookup whose first turn is long. The set-up is shown
once the store exists: the deployment file is written with it. The
deployment file is the one Layman writes for the Silica service; through it the session's Silica keeps its
counters in the same `state/` folder as the service.

**Read it, never write it.** A session should only read a store that Layman keeps. Its write mode is
`recipe`: a session's Silica only describes a correction and never makes one, and Layman rewrites the
store from its records at every Update anyway.

**What Layman can tell apart.** A session's Silica calls are listed in the tab's
[Activity](#activity-who-used-silica) under the session's name, and wear a **Silica** chip in Logs. Its
plugin's own lookup before each prompt, and its end-of-turn check, are not recorded by Layman: they show
only when the agent then calls a Silica tool. Once a session has used Silica, its turns (with what Silica
told it) are records like any other and go into the store at the next Update.

**Sandboxed sessions (glove).** A session that glove runs in a sandbox cannot see Layman's data folder,
so it cannot read the store until glove mounts it into the sandbox, read-only. That is glove's to do, and
not done yet: Layman never creates or changes anything under `~/.glove`.

## The API

All under `/api/knowledge/`, all 404 while the extension is off.

| Route | |
|---|---|
| `GET /status` | The store, the Silica service (`silica: { url, reachable, within, layman, error, start }`, reused for 10 s and while the store is being written; `?probe=1` asks again), the model, the harnesses |
| `POST /store/generate`, `/store/update`, `/store/remove` | The store's operations; progress as `knowledge:store` frames |
| `POST /scope` | Body: a scope. Answers `{ sessions, turns, behind, missing, prefixes, tooWide, outdated }` |
| `POST /queries` | Body: `{ question, scope, model?, parent? }` (`scope.thorough: true` for a Thorough question). Answers `202 { id }` and runs in the background; 400 for an empty question, a scope too wide, a Thorough scope of more sessions than `silica.thoroughSessions`, a model name over 200 characters or a full conversation, 404 for an unknown `parent`, 409 with no store or while `parent` runs, 429 with 2 already running. `parent` (an exchange's id or prefix) makes it a follow-up in that conversation |
| `POST /queries/:id/reanswer` | Body: `{ model? }`. The exchange's question answered again from its facts as checked (only the answer step); `202 { id }`. 409 while it runs, when it has no facts, or with no model set |
| `GET /queries?limit=&before=<id>` | Conversations, the latest asked in first: each its first kept exchange without steps and facts, plus `exchanges`, `lastId`, `lastAt` and `lastStatus` (how the latest exchange stands; `status` is the first's); `before` is an id of the last one of the page before. A conversation asked in while paging moves to the top, so a later page may list it again: tell them apart by `threadId` |
| `GET /queries/:id` | One exchange, whole; an unambiguous id prefix of 8 or more characters works |
| `GET /threads/:id` | A conversation by its `threadId`, or by any of its exchanges' ids or a prefix: `{ threadId, exchanges }`, oldest first, without steps and facts. The `threadId` still works once its first exchange is gone |
| `DELETE /queries/:id`, `DELETE /threads/:id`, `DELETE /queries` | Delete one exchange, its whole conversation (409 while one of it runs), or all that are not running |
| `GET /notes` | Every note, oldest first: `{ notes }`, each `{ id, text, createdAt, updatedAt, queryId, expiresAt }` (`expiresAt` is `updatedAt` plus `silica.noteDays`) |
| `POST /notes` | Body: `{ text, queryId? }`. `201` with the note; 400 for an empty text, one over 1,000 characters, a `queryId` that is not a kept question's id, or a 501st note (one is never dropped to make room) |
| `PUT /notes/:id` | Body: `{ text }` (a new text) or `{ renew: true }` (not both); either starts the note's time again. 404 for an unknown id |
| `DELETE /notes/:id` | Deletes a note |
| `PUT /queries/:id/note` | Body: `{ state: "dismissed" }`. Dismisses the exchange's proposed note (`proposedNote`); the exchange is sent again with `noteState`. A note posted with the exchange's `queryId` marks it `saved`. Either happens once. 400 when the answer proposed none, 409 while it runs |
| `GET /activity?sessions=<id,id>&from=&to=&limit=`, or `POST /activity` with `{ sessions, from, to, limit }` (for a long list of sessions) | Activity, newest first (at most 500, default 100): `{ rows }`, each a `question` (`id, at, question, status, error, facts` with each fact's verdict) or a `call` (`id` of the event, `at, sessionId, harness, action, via, subject, result`). No `sessions`: all |

A scope is `{ sessions: string[] | null, from: ms | null, to: ms | null, interim: boolean, tools: boolean }`;
`to` is exclusive (a day ends at the next midnight, as the Calendar writes it), and null runs until now.
A question's progress arrives as `knowledge:query` frames (at most every 100 ms, and once when it ends);
after any note changes (and after a Settings change to `silica.noteDays`), every note arrives as one
`knowledge:notes` frame.
`GET /api/resolve?id=` finds a kept question as the kind `knowledge` while the extension is on.

```sh
curl -s -X POST localhost:8880/api/knowledge/queries -H 'content-type: application/json' \
  -d '{"question": "How often should the tomatoes be watered?", "scope": {"sessions": null, "from": null, "to": null}}'
curl -s localhost:8880/api/knowledge/queries/<id>
```

## What goes in

- **Harnesses:** a checkbox per harness with recorded sessions. Open WebUI is one of them, though it is
  an extension.
- **Sessions from other hosts:** off by default. Sessions synced from another Layman (multi-host sync) are
  left out unless this is on.

A change takes effect at the next **Update**.

## Privacy

The store is a folder of plain files. It holds your prompts and answers as Layman recorded them, after the
PII filter, and the names of the tools each turn used. It never holds command lines, queries or paths
beyond their last two parts.

The store is local and is never synced to another host. Kept questions and notes are local too. Layman's only outbound calls for this feature are
to the configured Silica service and, through Layman's analysis engine, the model you set. A test fails on
any other network call in this code, on the server and in the browser.

`silica.token` is sent to the browser with the rest of the settings, as the Models API key is.

## Running Silica by hand

To try Silica on a store without touching your own Silica state, give it a state and home of its own:

```sh
export SILICA_HOME=/tmp/silica-x/home SILICA_STATE_DIR=/tmp/silica-x/state
export SILICA_STORE_PATH=~/.local/share/layman/silica/store
silica check-store
silica verify --all
```
