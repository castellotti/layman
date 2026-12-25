/**
 * The knowledge store's folder on disk. Every write and delete goes through `ensureInside`, so
 * nothing outside the store folder is touched, and a write is atomic (a temp file in the same
 * folder, then a rename), so Silica never reads half a file.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { createHash, randomBytes } from 'crypto';
import { RENDER_FORMAT, STORE_CONFIG, renderIndexes, renderNote, renderNotes, type RenderedEntry, type StoreNote } from './render.js';
import type { StoreSettings } from './source.js';

/** Layman's bookkeeping: a dot-folder Silica never reads. Its presence is what makes a folder a Layman store. */
export const MANIFEST = '.layman/manifest.json';

export interface ManifestSession extends RenderedEntry {
  /** `recorded_sessions.last_seen` when it was rendered. */
  lastSeen: number;
  /** Its recorded event count when it was rendered. */
  events: number;
  /** Its name and origin host's name when it was rendered: both are written into its files, and neither moves `last_seen`. */
  name: string;
  host: string;
  /**
   * A question brought its snapshot and new turns up to date but left its existing concepts alone
   * (`prepare.ts`): the store is not canonical for it until Update, which writes entries without it.
   */
  pending?: true;
}

export interface Manifest {
  v: 1;
  generatedAt: number;
  updatedAt: number;
  settings: StoreSettings;
  /** The base of the addresses in the concepts when they were written: a change makes every session behind. */
  baseUrl: string;
  /** `RENDER_FORMAT` when the store was written; absent is 1. Another makes every session behind. */
  format?: number;
  /** The bundle's size, without the manifest. */
  files: number;
  bytes: number;
  sessions: Record<string, ManifestSession>;
  /**
   * Each note in the store → a hash of the file written for it; absent is none. The file, not the note's
   * save time, because more than its text moves it: `noteDays`, the address base, and its conversation
   * being deleted (the link is dropped without a save).
   */
  notes?: Record<string, string>;
}

export class StoreError extends Error {}

/** What a folder holds, as far as the store is concerned. */
export type FolderState = 'absent' | 'empty' | 'store' | 'foreign';

export function folderState(dir: string): FolderState {
  if (!existsSync(dir)) return 'absent';
  if (!statSync(dir).isDirectory()) return 'foreign';
  if (existsSync(join(dir, MANIFEST))) return 'store';
  return readdirSync(dir).length === 0 ? 'empty' : 'foreign';
}

export function readManifest(dir: string): Manifest | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')) as Manifest;
    return parsed && parsed.v === 1 && parsed.sessions ? parsed : null;
  } catch {
    return null;
  }
}

/** A path with links resolved: the real path of what exists of it, and the rest as given. */
export function realExisting(path: string): string {
  let p = path;
  while (!existsSync(p)) {
    const up = dirname(p);
    if (up === p) break;
    p = up;
  }
  return join(realpathSync(p), relative(p, path));
}

/** `p` strictly inside `root` (both absolute and resolved). */
export function within(p: string, root: string): boolean {
  return p !== root && p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * `rel` resolved under `root`, or a `StoreError` when it would land outside: lexically (`..`, an
 * absolute path) or through a link (the real path of what exists of it must stay under the
 * root's real path).
 */
export function ensureInside(root: string, rel: string): string {
  const base = resolve(root);
  const target = resolve(base, rel);
  if (isAbsolute(rel) || !within(target, base) || !within(realExisting(target), realExisting(base))) {
    throw new StoreError(`Refused a path outside the store folder: ${rel}`);
  }
  return target;
}

/** Writes `text` atomically. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/** Writes `text` atomically when it differs from what is there. True when it wrote. */
export function writeIfDiffers(path: string, text: string): boolean {
  try {
    if (readFileSync(path, 'utf8') === text) return false;
  } catch {
    // absent: written below
  }
  writeAtomic(path, text);
  return true;
}

/** Writes a store file when its bytes differ from what is there. True when it wrote. */
export function writeIfChanged(root: string, rel: string, text: string): boolean {
  return writeIfDiffers(ensureInside(root, rel), text);
}

/** Deletes a store file, then its folders up to the root while they are empty. The bytes it held, or null when absent. */
export function removeStoreFile(root: string, rel: string): number | null {
  const path = ensureInside(root, rel);
  if (!existsSync(path)) return null;
  const size = statSync(path).size;
  unlinkSync(path);
  const base = resolve(root);
  for (let dir = dirname(path); within(dir, base); dir = dirname(dir)) {
    if (readdirSync(dir).length > 0) break;
    rmdirSync(dir);
  }
  return size;
}

/** The store-relative paths of everything a session put in the store, from its manifest entry. */
export function entryFiles(e: RenderedEntry): string[] {
  if (e.turns.length === 0) return [];
  const files = [`snapshots/${e.dir}.json`, `sessions/${e.dir}.md`, `turns/${e.dir}/index.md`];
  if (e.turns.some((t) => t.interim)) files.push(`interim/${e.dir}/index.md`);
  if (e.turns.some((t) => t.tools)) files.push(`tools/${e.dir}/index.md`);
  for (const t of e.turns) {
    files.push(`turns/${e.dir}/${t.file}.md`);
    if (t.interim) files.push(`interim/${e.dir}/${t.file}.md`);
    if (t.tools) files.push(`tools/${e.dir}/${t.file}.md`);
  }
  return files;
}

/** What the store's notes are rendered from: the notes, the address base and `silica.noteDays`. */
export interface NotesInput {
  notes: StoreNote[];
  baseUrl: string;
  noteDays: number;
}

/**
 * The root index, the folder indexes and Silica's store policy, from the manifest's entries, and
 * every note's concept with the notes folder's index. Notes are few and small, and always canonical
 * (nothing else writes them), so they are rendered whole whenever the root is.
 */
export function storeRoot(entries: RenderedEntry[], notes: NotesInput): Map<string, string> {
  const files = renderIndexes(entries, notes.notes.length > 0);
  for (const [rel, text] of renderNotes(notes.notes, notes.baseUrl, notes.noteDays)) files.set(rel, text);
  files.set('.silica/config.yaml', STORE_CONFIG);
  return files;
}

/** A note file's hash, as the manifest records it. */
const noteHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The manifest's record of the notes written: each note's file hash (absent without notes). */
export function notesRecord(input: NotesInput): Pick<Manifest, 'notes'> {
  if (input.notes.length === 0) return {};
  return { notes: Object.fromEntries(input.notes.map((n) => [n.id, noteHash(renderNote(n, input.baseUrl, input.noteDays))])) };
}

/** Notes the store does not match: added, deleted, or whose file would now differ from the one written. */
export function notesBehind(m: Manifest, input: NotesInput): number {
  const kept = m.notes ?? {};
  const now = notesRecord(input).notes ?? {};
  const changed = Object.entries(now).filter(([id, hash]) => kept[id] !== hash).length;
  return changed + Object.keys(kept).filter((id) => !(id in now)).length;
}

/** The store was written by another `renderSession` than this one's: Update rewrites every session. */
export const outdated = (m: Manifest): boolean => (m.format ?? 1) !== RENDER_FORMAT;

export const manifestText = (m: Manifest): string => JSON.stringify(m, null, 1) + '\n';
