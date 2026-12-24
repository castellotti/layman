/**
 * A query's first step: bring the store up to date for the sessions it covers
 * (docs/extensions/silica.md → "How a question is answered").
 *
 * For each session in scope that is new or behind its record, the snapshot (the source every
 * fact is checked against) is rewritten and the concepts of new turns are added, with the index
 * files and the manifest. **An existing concept file is never rewritten here**: finding that one
 * no longer matches its source, answering from the source and returning the corrected file is
 * Silica's work, and what the Knowledge tab shows. Update in Settings is what puts every file
 * back to its canonical bytes.
 *
 * A store written by an older Layman (`outdated`, `RENDER_FORMAT`) is treated like any other: a
 * session is refreshed only when its record moved, never for the format alone (every question
 * would otherwise render up to 200 sessions again, which stay pending until Update). What this
 * step writes is in the current format; the concepts already there keep theirs, and the manifest
 * keeps its `format`, so the status still asks for Update.
 *
 * The notes are brought up to date too (changed ones written, deleted ones removed), whatever the
 * scope: they are few and small, always Layman's canonical rendering, and a note saved a moment ago
 * must be searched by the next question.
 */
import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import type { TimelineEvent } from '../events/types.js';
import { inStore, renderStored, type SessionSummary, type StoreSettings } from './source.js';
import {
  MANIFEST, ensureInside, manifestText, notesBehind, notesRecord, removeStoreFile, storeRoot, writeAtomic,
  type Manifest, type ManifestSession, type NotesInput,
} from './store-files.js';
import { notePath } from './render.js';
import type { KnowledgeScope } from './scope.js';

/** Most sessions one query refreshes; the rest are left for Update. */
export const PREPARE_LIMIT = 200;

export interface PrepareResult {
  /** Sessions whose snapshot was written (new to the store, or behind). */
  refreshed: number;
  /** Turns new to the store (their concepts were added). */
  added: number;
  /** Sessions in scope that are behind but past the limit. */
  left: number;
  /** Chosen sessions the settings keep out of the store (a harness switched off, another host). */
  excluded: number;
  /** The manifest after the step. */
  manifest: Manifest;
  /** Every recorded session, as read for the step (names and harnesses for the facts). */
  sessions: SessionSummary[];
}

export interface PrepareInput {
  dir: string;
  manifest: Manifest;
  /** Every recorded session (`listSessions`). */
  sessions: SessionSummary[];
  /** The settings the store was made with (`manifest.settings`): a change takes effect at Update. */
  settings: StoreSettings;
  eventsFor: (sessionId: string) => TimelineEvent[];
  baseUrl: string;
  /** The notes as the database holds them now. */
  notes: NotesInput;
  /** Yields to the event loop between sessions. */
  tick?: () => Promise<void>;
}

const lastActive = (s: SessionSummary): number => Math.max(s.lastSeen, s.lastEvent ?? 0);

/**
 * Whether a session's record is newer than what the store holds. The address base and the
 * format are not compared: they change concepts, which this step does not rewrite (Update does).
 */
export function isBehind(s: SessionSummary, e: ManifestSession | undefined): boolean {
  return !e || e.lastSeen !== s.lastSeen || e.events !== s.events || e.name !== s.name || e.host !== s.host;
}

/** The sessions a scope reaches that are behind, newest first, and the chosen ones the settings leave out. */
export function behindInScope(
  sessions: SessionSummary[],
  manifest: Manifest,
  settings: StoreSettings,
  scope: Pick<KnowledgeScope, 'sessions' | 'from' | 'to'>,
): { behind: SessionSummary[]; excluded: number } {
  const chosen = scope.sessions ? new Set(scope.sessions) : null;
  let excluded = 0;
  const behind: SessionSummary[] = [];
  for (const s of sessions) {
    if (chosen && !chosen.has(s.id)) continue;
    if (!inStore(s, settings)) {
      if (chosen) excluded++;
      continue;
    }
    // A session overlaps a time range when it started before the end and was active after the start.
    if (scope.to !== null && s.started >= scope.to) continue;
    if (scope.from !== null && lastActive(s) < scope.from) continue;
    if (isBehind(s, manifest.sessions[s.id])) behind.push(s);
  }
  behind.sort((a, b) => lastActive(b) - lastActive(a) || (a.id < b.id ? -1 : 1));
  return { behind, excluded };
}

/** Whether a store path names a session's concept (which this step adds but never rewrites); a note is always rewritten. */
const isConcept = (rel: string): boolean =>
  rel.endsWith('.md') && rel !== 'index.md' && !rel.endsWith('/index.md') && !rel.startsWith('notes/');

export async function prepareStore(input: PrepareInput, scope: Pick<KnowledgeScope, 'sessions' | 'from' | 'to'>): Promise<PrepareResult> {
  const { dir, settings, baseUrl } = input;
  const { behind, excluded } = behindInScope(input.sessions, input.manifest, settings, scope);
  const todo = behind.slice(0, PREPARE_LIMIT);
  const manifest: Manifest = { ...input.manifest, sessions: { ...input.manifest.sessions } };
  let added = 0;
  let { files, bytes } = manifest;

  /** Writes a file when it differs (a concept only when absent), keeping the manifest's size in step. */
  const put = (rel: string, text: string): void => {
    const path = ensureInside(dir, rel);
    if (isConcept(rel) && existsSync(path)) return;
    let old: string | null = null;
    try {
      old = readFileSync(path, 'utf8');
    } catch {
      // absent: written below
    }
    if (old === text) return;
    writeAtomic(path, text);
    bytes += Buffer.byteLength(text) - (old === null ? 0 : Buffer.byteLength(old));
    if (old === null) files++;
  };

  for (const s of todo) {
    const { files: rendered, entry } = renderStored(s, input.eventsFor(s.id), baseUrl);
    for (const [rel, text] of rendered) put(rel, text);
    // A turn the record no longer has keeps its line while its files are still there, so Update removes them.
    const old = manifest.sessions[s.id];
    const oldIds = new Set(old?.turns.map((t) => t.id));
    const newIds = new Set(entry.turns.map((t) => t.id));
    added += entry.turns.filter((t) => !oldIds.has(t.id)).length;
    const kept = old ? old.turns.filter((t) => !newIds.has(t.id)) : [];
    // A session the store already held kept its old concepts (its session concept at least): not canonical until Update.
    manifest.sessions[s.id] = { ...entry, turns: [...entry.turns, ...kept].sort((a, b) => a.at - b.at), ...(old ? { pending: true as const } : {}) };
    await input.tick?.();
  }
  const notesStale = notesBehind(input.manifest, input.notes) > 0;
  if (todo.length > 0 || notesStale) {
    const root = storeRoot(Object.values(manifest.sessions), input.notes);
    for (const [rel, text] of root) put(rel, text);
    // Notes deleted since, and the notes folder's index once none is left.
    for (const rel of [...Object.keys(input.manifest.notes ?? {}).map(notePath), 'notes/index.md']) {
      if (root.has(rel)) continue;
      const path = ensureInside(dir, rel);
      if (!existsSync(path)) continue;
      bytes -= statSync(path).size;
      files--;
      removeStoreFile(dir, rel);
    }
    delete manifest.notes;
    delete manifest.noteDays;
    Object.assign(manifest, notesRecord(input.notes));
    manifest.files = files;
    manifest.bytes = bytes;
    // `updatedAt` stays: it says when Update last made every file canonical, which this step does not.
    writeAtomic(join(dir, MANIFEST), manifestText(manifest));
  }
  return { refreshed: todo.length, added, left: behind.length - todo.length, excluded, manifest, sessions: input.sessions };
}
