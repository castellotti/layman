/**
 * The knowledge store's files, as text (docs/extensions/silica.md → "The store").
 *
 * Pure: a session's record in, the exact bytes of its snapshot and concepts out. The store
 * is a function of Layman's records and the settings alone, so Generate, Remove, Generate
 * gives the same bytes; nothing here reads a clock or the disk. The tests pin these texts,
 * and the Silica test holds them to Silica's own rules.
 */
import { createHash } from 'crypto';
import { buildUrl } from '../export/urls.js';
import { folderNames, folderOf } from './folder.js';

export { folderNames, folderOf };

/** One turn as the store holds it: the turn rule's prompt and answer, and what else it did. */
export interface StoreTurn {
  /** The prompt event's id: the turn's address. */
  id: string;
  /** 1-based position in the session. */
  n: number;
  /** When the prompt was recorded (ms). */
  at: number;
  prompt: string;
  /** The turn rule's response; empty when the turn has none. */
  response: string;
  /** The agent's other messages that said something, oldest first. */
  interim: string[];
  /** One entry per tool call, in order: the tool's name and its names-only label (`safeLabel`). */
  tools: Array<{ name: string; label: string }>;
}

export interface StoreSession {
  id: string;
  /** The session's display name, else empty. */
  name: string;
  /** Its agent type. */
  harness: string;
  /** The last part of its folder, else empty. */
  project: string;
  /** Its working folder as `folderOf` writes it (`~/a/b`), else empty. */
  folder: string;
  /** The origin host's name; empty for this host. */
  host: string;
  started: number;
  lastActive: number;
  turns: StoreTurn[];
}

/** A turn's line in the manifest. */
export interface ManifestTurn {
  id: string;
  /** Its file name, without `.md` (`safeName(id)`). */
  file: string;
  at: number;
  title: string;
  interim: boolean;
  tools: boolean;
}

/** What rendering a session tells the manifest; the generator adds `lastSeen` and `events`. */
export interface RenderedEntry {
  /** The session's folder and file name (`safeName(id)`). */
  dir: string;
  title: string;
  description: string;
  turns: ManifestTurn[];
}

export interface RenderedSession {
  /** Store-relative path → text. */
  files: Map<string, string>;
  entry: RenderedEntry;
}

/** The store's policy for Silica, written as is. */
export const STORE_CONFIG = `format: okf
role: store
title: Layman knowledge
sources:
  allow:
    - { kind: file, path: snapshots }
  maxAge: { file: 0s, git: 5m, http: 15m }
  allowRegexExtractor: false
  allowAttestedSubmissions: false
write: { mode: recipe, attribution: none, confirm: never, automerge: never, gate: manual }
research: { inline: false }
`;

/**
 * Most characters of one Silica answer, for the start command. Silica's default (32,000) cuts
 * facts from the end of a lookup's list, and one long recorded answer can leave none: a turn's
 * whole text is one fact, and the service sends each result twice (as data and as text).
 */
export const MAX_OUTPUT = 2_000_000;

/**
 * The deployment file the Silica service is started with. `storePath` as Silica should read it
 * (relative paths are against this file's folder). `state` is named because a deployment file
 * without it puts Silica's state in its default folder, whatever `SILICA_STATE_DIR` says.
 * `tokenEnv` names the environment variable holding the token callers must send: Silica refuses
 * to listen beyond loopback (as in a container) without one, and a file names it, never holds it.
 */
export function deploymentConfig(storePath: string, tokenEnv?: string): string {
  const server = tokenEnv ? `{ port: 8787, tokens: [{ label: layman, env: ${tokenEnv} }] }` : '{ port: 8787 }';
  const how = tokenEnv
    ? `Silica's container beside Layman starts with it (docker-compose.silica.yml), the token in ${tokenEnv}`
    : `Start Silica with: silica mcp --http --max-output ${MAX_OUTPUT} --config <this file>`;
  return `# Written by Layman. ${how}
stores:
  - { id: layman, path: ${JSON.stringify(storePath)} }
state: state
server: ${server}
deadlineMs: 20000
`;
}

/** Plain enough to be a name as is: lower case only, because macOS and Windows disks ignore case. */
const SAFE = /^[a-z0-9._-]{1,120}$/;

/**
 * An id as a file or folder name: as is when it is plain, else every other character as `_`
 * and the first 8 hex of its SHA-256 appended, so two ids never share a name. Three more cases
 * take the second form: an id with capitals (two ids that differ only in case would share a file
 * on a case-insensitive disk), a leading `.` (the folder would be hidden; `.layman` is the
 * store's own), and `index` (it would be its folder's index).
 */
export function safeName(id: string): string {
  if (SAFE.test(id) && !id.startsWith('.') && id !== 'index') return id;
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return `${id.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\./, '_').slice(0, 100)}-${hash}`;
}

/** A JSON pointer from its segments (RFC 6901: `~` as `~0`, `/` as `~1`). */
export function pointer(...segments: string[]): string {
  return segments.map((s) => '/' + s.replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}

/** A YAML scalar that no value can break: JSON's string form is valid YAML. */
const q = (s: string): string => JSON.stringify(s);

const iso = (ms: number): string => new Date(ms).toISOString();

/** A markdown link's text, with what would end it escaped. */
const linkText = (s: string): string => s.replace(/[\\[\]]/g, (c) => '\\' + c);

const TITLE_MAX = 80;

/** A text's first line that says something, cut at 80 characters; empty when it has none. */
function firstLine(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  const chars = Array.from(line);
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX - 1).join('') + '…' : line;
}

/** A turn's title: its prompt's first line that says something, cut at 80 characters. */
export function turnTitle(prompt: string): string {
  return firstLine(prompt) || '(empty prompt)';
}

export function sessionTitle(s: Pick<StoreSession, 'id' | 'name' | 'harness'>): string {
  return s.name.replace(/\s+/g, ' ').trim() || `${s.harness} session ${s.id.slice(0, 8)}`;
}

/**
 * The version of what `renderSession` writes. The manifest records it, and a store written in
 * another counts every session as behind, so Update rewrites them all once: without it a change
 * to every concept (a new fact, new tags) would leave the old files in place, since no record moved.
 * Raise it with any change to the bytes rendered for an unchanged record.
 */
export const RENDER_FORMAT = 2;

/** The last part of a cwd's folder, else empty (the home folder, redacted to `~` or not, says nothing). */
export function projectOf(cwd: string): string {
  return folderOf(cwd).split('/').filter((n) => n !== '~').pop() ?? '';
}

/** A session's tags: its harness, project and host, then its folder's names not already there. */
export function sessionTags(s: Pick<StoreSession, 'harness' | 'project' | 'host' | 'folder'>): string[] {
  return [...new Set([s.harness, s.project, s.host, ...folderNames(s.folder)].filter(Boolean))];
}

/** A turn's text as stored: the prompt and the final answer. */
export function turnText(t: Pick<StoreTurn, 'prompt' | 'response'>): string {
  const response = t.response.trim() || '_No response recorded._';
  return `## Prompt\n\n${t.prompt.trim()}\n\n## Response\n\n${response}\n`;
}

/** The interim messages as stored, or null when the turn has none. */
export function interimText(t: Pick<StoreTurn, 'interim'>): string | null {
  const said = t.interim.map((m) => m.trim()).filter((m) => m !== '');
  return said.length ? said.join('\n\n---\n\n') + '\n' : null;
}

/** One line per distinct tool and label, in first-use order, or null when the turn made no call. */
export function toolsText(t: Pick<StoreTurn, 'tools'>): string | null {
  const counts = new Map<string, { name: string; label: string; n: number }>();
  for (const { name, label } of t.tools) {
    const key = `${name}\u0000${label}`;
    const seen = counts.get(key);
    if (seen) seen.n++;
    else counts.set(key, { name, label, n: 1 });
  }
  if (counts.size === 0) return null;
  return [...counts.values()]
    .map(({ name, label, n }) => `- ${name}${label && label !== name ? `: ${label}` : ''}${n > 1 ? ` ×${n}` : ''}\n`)
    .join('');
}

function snapshotText(s: StoreSession): string {
  // No prototype, so a turn id such as `__proto__` is a key like any other.
  const turns: Record<string, Record<string, unknown>> = Object.create(null);
  for (const t of s.turns) {
    const interim = interimText(t);
    const tools = toolsText(t);
    turns[t.id] = {
      n: t.n,
      at: iso(t.at),
      text: turnText(t),
      ...(interim !== null ? { interim } : {}),
      ...(tools !== null ? { tools } : {}),
    };
  }
  const snapshot = {
    v: 1,
    session: {
      id: s.id,
      name: s.name,
      harness: s.harness,
      project: s.project,
      folder: s.folder,
      host: s.host,
      started: iso(s.started),
      last_active: iso(s.lastActive),
      turns: s.turns.length,
    },
    turns,
  };
  return JSON.stringify(snapshot, null, 1) + '\n';
}

const SOURCE_TITLE = "Layman's record of this session";

function sourcesBlock(snapshot: string): string {
  return `sources:
  - { id: record, resource: ${q(snapshot)}, title: ${q(SOURCE_TITLE)} }
x-silica:
  v: 1
  sources:
    record: { kind: file, path: ${q(snapshot)} }
  facts:
`;
}

const fact = (id: string, at: string, ptr: string): string =>
  `    - { id: ${id}, at: ${at}, source: record, mode: derived, extract: { kind: json-pointer, pointer: ${q(ptr)} } }\n`;

const flow = (items: string[]): string => `[${items.map(q).join(', ')}]`;

type Kind = { folder: 'turns' | 'interim' | 'tools'; type: string; factId: string; prefix: string };

const KINDS: Record<'turn' | 'interim' | 'tools', Kind> = {
  turn: { folder: 'turns', type: 'Turn', factId: 'turn', prefix: '' },
  interim: { folder: 'interim', type: 'Turn messages', factId: 'interim', prefix: 'Messages: ' },
  tools: { folder: 'tools', type: 'Turn tools', factId: 'tools', prefix: 'Tools: ' },
};

function turnConcept(
  kind: Kind, s: StoreSession, t: StoreTurn, body: string, title: string, description: string,
  tags: string[], snapshot: string, baseUrl: string,
): string {
  const resource = buildUrl(baseUrl, { kind: 'turn', sessionId: s.id, promptEventId: t.id });
  return `---
type: ${kind.type}
title: ${q(kind.prefix + title)}
description: ${q(description)}
resource: ${q(resource)}
tags: ${flow(tags)}
timestamp: ${q(iso(t.at))}
layman: { session: ${q(s.id)}, turn: ${q(t.id)}, n: ${t.n} }
${sourcesBlock(snapshot)}${fact(kind.factId, '{ body: true }', pointer('turns', t.id, kind.factId === 'turn' ? 'text' : kind.factId))}---

${body}`;
}

/** The session's fields, each a fact checked against the snapshot. A fact id is `[a-z0-9-]+` (Silica's rule), so `last_active`'s fact is `last-active`. */
const SESSION_FIELDS = ['harness', 'project', 'folder', 'started', 'last_active', 'turns'] as const;

function sessionConcept(s: StoreSession, entry: RenderedEntry, tags: string[], snapshot: string, baseUrl: string): string {
  const values: Record<(typeof SESSION_FIELDS)[number], string> = {
    harness: q(s.harness),
    project: q(s.project),
    folder: q(s.folder),
    started: q(iso(s.started)),
    last_active: q(iso(s.lastActive)),
    turns: String(s.turns.length),
  };
  const links = entry.turns.map((t) => `* [${linkText(t.title)}](/turns/${entry.dir}/${t.file}.md)\n`).join('');
  return `---
type: Session
title: ${q(entry.title)}
description: ${q(entry.description)}
resource: ${q(buildUrl(baseUrl, { kind: 'session', sessionId: s.id }))}
tags: ${flow(tags)}
${SESSION_FIELDS.map((f) => `${f}: ${values[f]}\n`).join('')}layman: { session: ${q(s.id)} }
${sourcesBlock(snapshot)}${SESSION_FIELDS.map((f) => fact(f.replace(/_/g, '-'), `{ field: ${f} }`, pointer('session', f))).join('')}---

# Turns

${links}`;
}

/** A folder's index: what it holds, one link per line. */
function folderIndex(heading: 'Subdirectories' | 'Concepts', lines: string[]): string {
  return `# ${heading}\n\n${lines.join('')}`;
}

/**
 * Everything one session puts in the store: its snapshot (the source of every fact it holds),
 * its session concept, a concept per turn (and per turn's messages and tools, when it has any)
 * and its folders' indexes. A session with no turn puts nothing in the store.
 */
export function renderSession(s: StoreSession, baseUrl: string): RenderedSession {
  const dir = safeName(s.id);
  const snapshot = `snapshots/${dir}.json`;
  const title = sessionTitle(s);
  const label = s.name.trim() ? `session ${title}` : title;
  const where = [s.harness, s.project, s.host && `on ${s.host}`].filter(Boolean);
  const tags = sessionTags(s);
  const day = iso(s.started).slice(0, 10);
  const entry: RenderedEntry = {
    dir,
    title,
    description: [...where, `${s.turns.length} ${s.turns.length === 1 ? 'turn' : 'turns'} from ${day}`].join(' · '),
    turns: [],
  };
  const files = new Map<string, string>();
  if (s.turns.length === 0) return { files, entry };

  const lists: Record<'turns' | 'interim' | 'tools', string[]> = { turns: [], interim: [], tools: [] };
  for (const t of s.turns) {
    const file = safeName(t.id);
    const tTitle = turnTitle(t.prompt);
    const description = [...where, `turn ${t.n} of ${label}`].join(' · ');
    const bodies = { turn: turnText(t), interim: interimText(t), tools: toolsText(t) };
    for (const key of ['turn', 'interim', 'tools'] as const) {
      const body = bodies[key];
      if (body === null) continue;
      const kind = KINDS[key];
      files.set(`${kind.folder}/${dir}/${file}.md`, turnConcept(kind, s, t, body, tTitle, description, tags, snapshot, baseUrl));
      lists[kind.folder].push(`* [${linkText(kind.prefix + tTitle)}](${file}.md)\n`);
    }
    entry.turns.push({ id: t.id, file, at: t.at, title: tTitle, interim: bodies.interim !== null, tools: bodies.tools !== null });
  }
  for (const folder of ['turns', 'interim', 'tools'] as const) {
    if (lists[folder].length) files.set(`${folder}/${dir}/index.md`, folderIndex('Concepts', lists[folder]));
  }
  files.set(snapshot, snapshotText(s));
  files.set(`sessions/${dir}.md`, sessionConcept(s, entry, tags, snapshot, baseUrl));
  return { files, entry };
}

// ── Notes ──────────────────────────────────────────────────────────────────────

/** A note as the store renders it (`knowledge/notes.ts`'s, without its creation time). */
export interface StoreNote {
  id: string;
  text: string;
  /** Its last save: the attestation's `at`. */
  updatedAt: number;
  /** The exchange it was said in, else null. */
  queryId: string | null;
}

/** Who vouches for every note: a fixed label, never a name or an address. */
export const NOTE_BY = 'human:layman-user';
export const NOTE_SOURCE_TITLE = 'Said in this conversation';
/** A note written in Settings was said in Layman itself, which has no address of its own for it. */
export const NOTE_SETTINGS_TITLE = "Written in Layman's Settings";
/** Silica's own limit on a note's tags (`MAX_NOTE_TAGS`), `note` included. */
const NOTE_TAGS = 8;
/** Silica's tag form (`NOTE_TAG` in its `core/src/submit.ts`): one word of letters, digits, `-`, `_` or `/`. */
const TAG = /^[A-Za-z0-9][A-Za-z0-9_/-]{0,39}$/;
/** Words that say nothing about a note's subject, left out of its tags. */
const STOP_WORDS = new Set(`a an and are as at be been but by can do does for from had has have he her his i if in into is it its
me my no not of on or our she so that the their them then there these they this those to under up us was we were what when where
which who will with you your all any each every one only also than too very just about over after before`.split(/\s+/));

/** An ISO time in whole seconds, as Silica's attestations are written. */
const isoSeconds = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** A note's title: its text's first line, cut at 80 characters. */
export const noteTitle = (text: string): string => firstLine(text) || '(empty note)';

/** A note's tags: `note`, then the words of its title that are not common words, lower case, at most 8 in all. */
export function noteTags(title: string): string[] {
  const words = title.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((w) => w.length > 1 && !STOP_WORDS.has(w) && TAG.test(w));
  return [...new Set(['note', ...words])].slice(0, NOTE_TAGS);
}

/** The store path of a note's concept. */
export const notePath = (id: string): string => `notes/${safeName(id)}.md`;

/**
 * A note's concept: its text as the body and one fact, `note`, **attested** (a person's word until
 * `expires`, never checked against a source; Silica needs an `attested` source recipe for that). Where
 * it was said (the conversation's address, or Layman's for a note written in Settings) is its OKF
 * source: provenance, which Silica never fetches.
 */
export function renderNote(n: StoreNote, baseUrl: string, noteDays: number): string {
  const title = noteTitle(n.text);
  const at = isoSeconds(n.updatedAt);
  const expires = isoSeconds(n.updatedAt + noteDays * 86_400_000);
  // Silica wants every recipe's source listed with a resource: the conversation, or Layman for a Settings note.
  const [resource, said] = n.queryId === null
    ? [buildUrl(baseUrl, { kind: 'dashboard' }), NOTE_SETTINGS_TITLE]
    : [buildUrl(baseUrl, { kind: 'knowledge', queryId: n.queryId }), NOTE_SOURCE_TITLE];
  return `---
type: Note
title: ${q(title)}
tags: ${flow(noteTags(title))}
layman: { note: ${q(n.id)}, query: ${n.queryId === null ? 'null' : q(n.queryId)} }
sources:
  - { id: said, resource: ${q(resource)}, title: ${q(said)} }
x-silica:
  v: 1
  sources:
    said: { kind: attested }
  facts:
    - { id: note, at: { body: true }, source: said, mode: attested, attest: { by: ${q(NOTE_BY)}, at: ${q(at)}, expires: ${q(expires)} } }
---

${n.text.trim()}
`;
}

/** Every note's concept and the notes folder's index (none without notes), oldest first as given. */
export function renderNotes(notes: StoreNote[], baseUrl: string, noteDays: number): Map<string, string> {
  const files = new Map<string, string>();
  for (const n of notes) files.set(notePath(n.id), renderNote(n, baseUrl, noteDays));
  if (notes.length) {
    files.set('notes/index.md', folderIndex('Concepts', notes.map((n) => `* [${linkText(noteTitle(n.text))}](${safeName(n.id)}.md)\n`)));
  }
  return files;
}

export const ROOT_FOLDERS = [
  { folder: 'sessions', name: 'Sessions', about: 'One concept per recorded session' },
  { folder: 'turns', name: 'Turns', about: "Each turn's prompt and final answer" },
  { folder: 'interim', name: 'Messages', about: "The agent's interim messages, per turn" },
  { folder: 'tools', name: 'Tools', about: 'The tools each turn used, names only' },
  { folder: 'notes', name: 'Notes', about: "What the person taught Layman: their word, not a record" },
] as const;

/**
 * The store's root and top-level indexes, from what the sessions put in it and whether it holds
 * notes (their folder's own index is `renderNotes`'). A function of the manifest's entries alone, so
 * Update can rewrite them without reading any session.
 */
export function renderIndexes(entries: RenderedEntry[], notes = false): Map<string, string> {
  const kept = entries.filter((e) => e.turns.length > 0).sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const files = new Map<string, string>();
  const line = (e: RenderedEntry, target: string): string => `* [${linkText(e.title)}](${target}) - ${e.description}\n`;
  const sub: Record<'turns' | 'interim' | 'tools', string[]> = {
    turns: kept.map((e) => line(e, `${e.dir}/`)),
    interim: kept.filter((e) => e.turns.some((t) => t.interim)).map((e) => line(e, `${e.dir}/`)),
    tools: kept.filter((e) => e.turns.some((t) => t.tools)).map((e) => line(e, `${e.dir}/`)),
  };
  const present = ROOT_FOLDERS.filter(({ folder }) =>
    folder === 'notes' ? notes : (folder === 'sessions' ? kept.length : sub[folder].length) > 0);
  files.set(
    'index.md',
    `---\nokf_version: "0.2"\n---\n\n${folderIndex('Subdirectories', present.map((f) => `* [${f.name}](${f.folder}/) - ${f.about}\n`))}`,
  );
  if (kept.length) files.set('sessions/index.md', folderIndex('Concepts', kept.map((e) => line(e, `${e.dir}.md`))));
  for (const folder of ['turns', 'interim', 'tools'] as const) {
    if (sub[folder].length) files.set(`${folder}/index.md`, folderIndex('Subdirectories', sub[folder]));
  }
  return files;
}
