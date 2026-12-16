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

> **Status.** This release builds the store, manages it from Settings and answers questions through
> the API. The **Knowledge** tab comes in a later release.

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
```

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

A session concept holds five facts as frontmatter fields: `harness`, `project`, `started`, `last_active`
(fact id `last-active`) and `turns`. These are what drift as a session goes on.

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
  Silica's state are untouched.

The settings never let these touch Silica's own files. A store folder that is Layman's `silica` folder,
holds it, or lies inside Silica's `state/` is refused.

Only one operation runs at a time. Settings shows its progress ("412 of 1,259 sessions"), then a state line
such as "906 sessions · 5,902 turns · 88 MB · generated 12 Dec 14:02 · 3 sessions behind".

A session is **behind** when its records no longer match what the store was made from. That happens when:

- it gained events;
- it was renamed;
- its host was renamed;
- it is gone or switched off;
- Layman's public URL changed (every concept holds its address).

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
   refreshed this way as behind until the next Update, which makes every file canonical again. With no
   store the question is refused: generate the store first.
2. **Plan** (the model, only when one is set and `silica.expandQueries` is on). Before it, Layman asks
   Silica for its tools (`tools/list`, milliseconds): a service that is down, or too old to take `within`,
   fails the question here, before the model is asked anything. The model then turns the question into up
   to three keyword searches; the question itself is always the first. It may use 1,000 tokens, because a
   model that reasons before it answers spends most of a smaller allowance thinking and returns nothing. A
   reply that is not the expected JSON falls back to the question as asked.
3. **Lookup** (Silica). Each search is a `silica_lookup` confined to the scope with `within` (the turn
   folders, or single turns when a time range cuts a session), one search at a time. Silica ranks the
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
   cite them as `[n]`. Facts Silica could not verify are marked so.

Without a model the result is the checked facts themselves. A failed plan or answer leaves the facts
standing; a failed prepare or lookup fails the question, with the reason (for an unreachable service, its
address and the command that starts it).

### What the checks mean

Each fact comes back with Silica's verdict, which the Knowledge tab shows as a chip:

| Silica says | Shown as | Meaning |
|---|---|---|
| `re-derived`, no correction | **Verified** | The fact matches Layman's record now |
| `re-derived`, with a correction | **Updated** | The store was out of date; Silica answered from the record and Layman wrote the correction |
| `unchanged` | **Unchanged** | Not changed since it was last checked |
| `terms-present` or `unverified` | **Not verified** | The check could not be completed; Silica says why |

A check shows that the store matches **Layman's record**, not that the record is true: an assistant's
answer is checked against what the assistant said, which may have been wrong. Silica's own
[limitations](https://github.com/castellotti/silica/blob/main/docs/limitations.md) say more.

### Kept questions

Every question is kept, with its scope, steps, facts and answer, in Layman's database (the
`knowledge_queries` table), at most 500, the oldest going first. They are **local**: never synced to
another host, as they say what one person asked. Each has an address, `/k/<id>`, which `/api/resolve` knows (the browser opens it once the Knowledge tab is there), and can be deleted. A
question that was running when Layman stopped is marked failed at the next start.

### What is sent where

- To the **Silica service** (`silica.url`): the search queries, the scope as folder names, and nothing
  else. Silica reads the store from disk.
- To the **model** (Settings → Models), when one is set: the question (to plan searches), and the
  question with the facts found (to answer). The facts are recorded text, already through the PII filter
  when they were recorded; the question goes through the same filter before it is kept or sent.

## The API

All under `/api/knowledge/`, all 404 while the extension is off.

| Route | |
|---|---|
| `GET /status` | The store, the Silica service (`silica: { url, reachable, within, layman, error, start }`, reused for 10 s and while the store is being written; `?probe=1` asks again), the model, the harnesses |
| `POST /store/generate`, `/store/update`, `/store/remove` | The store's operations; progress as `knowledge:store` frames |
| `POST /scope` | Body: a scope. Answers `{ sessions, turns, behind, missing, prefixes, tooWide }` |
| `POST /queries` | Body: `{ question, scope }`. Answers `202 { id }` and runs in the background; 400 for an empty question or a scope too wide, 409 with no store, 429 with 2 already running |
| `GET /queries?limit=&before=<id>` | Kept questions, newest first, without their steps and facts; `before` is the last id of the page before |
| `GET /queries/:id` | One, whole; an unambiguous id prefix of 8 or more characters works |
| `DELETE /queries/:id`, `DELETE /queries` | Delete one, or all that are not running |

A scope is `{ sessions: string[] | null, from: ms | null, to: ms | null, interim: boolean, tools: boolean }`.
A question's progress arrives as `knowledge:query` frames (at most every 100 ms, and once when it ends).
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

The store is local and is never synced to another host. Kept questions are local too. Layman's only outbound calls for this feature are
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
