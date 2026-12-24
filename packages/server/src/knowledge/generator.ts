/**
 * Generate, Update and Remove the knowledge store (docs/extensions/silica.md → "The store").
 *
 * Layman's database is the source of truth: the store is derived from it, can be removed and
 * generated again to the same bytes, and nothing is ever read from it back into Layman's
 * records. One operation runs at a time; each yields to the event loop between sessions so a
 * thousand-session Generate does not stall the hooks.
 */
import { mkdirSync, mkdtempSync, renameSync, rmdirSync } from 'fs';
import { rm } from 'fs/promises';
import { basename, dirname, join, relative, sep } from 'path';
import type { Database } from '../db/database.js';
import type { TimelineEvent } from '../events/types.js';
import { RENDER_FORMAT, ROOT_FOLDERS, deploymentConfig, notePath, type StoreNote } from './render.js';
import { inStore, listSessions, renderStored, type SessionSummary, type StoreSettings } from './source.js';
import { behindInScope, isBehind, prepareStore, type PrepareResult } from './prepare.js';
import { withinFor, type KnowledgeScope } from './scope.js';
import { applyCorrections, type ApplyResult } from './apply.js';
import type { SilicaFact } from './silica-types.js';
import {
  MANIFEST, StoreError, ensureInside, entryFiles, folderState, manifestText, notesBehind, notesRecord, outdated, readManifest, realExisting,
  removeStoreFile, storeRoot, within, writeAtomic, writeIfChanged, writeIfDiffers,
  type Manifest, type ManifestSession, type NotesInput,
} from './store-files.js';

export type StoreOp = 'generate' | 'update';

export interface StoreProgress {
  op: StoreOp;
  done: number;
  total: number;
}

export interface StoreResult {
  /** Sessions in the store. */
  sessions: number;
  written: number;
  removed: number;
  unchanged: number;
}

export interface StoreStatus {
  /** The store folder, absolute. */
  dir: string;
  exists: boolean;
  /** The folder exists and holds something that is not a Layman store. */
  foreign: boolean;
  sessions: number;
  turns: number;
  files: number;
  bytes: number;
  generatedAt: number | null;
  updatedAt: number | null;
  /** Sessions whose records differ from what the store was made from (new, changed, gone or excluded). */
  behind: number;
  /** The store was written by an older Layman (`RENDER_FORMAT`): every session is behind until Update. */
  outdated: boolean;
  /** Notes in the store. */
  notes: number;
  /** Notes the store does not match (added, changed or deleted since): the next question or Update writes them. */
  notesBehind: number;
  running: StoreProgress | null;
}

export interface GeneratorDeps {
  db: Database;
  /** A session's recorded events (`TurnStore.eventsFor`). */
  eventsFor: (sessionId: string) => TimelineEvent[];
  /** The store folder, absolute (`silicaStoreDir`). */
  storeDir: () => string;
  /** `<data dir>/silica`, where the deployment file goes. */
  silicaDir: () => string;
  settings: () => StoreSettings;
  /** The base of the addresses written into concepts (`resolveInstanceUrl`). */
  baseUrl: () => string;
  /** The person's notes (`NoteStore.list`), rendered into `notes/`; none when absent. */
  notes?: () => StoreNote[];
  /** `silica.noteDays`: how long a note's attestation lasts from its last save. */
  noteDays?: () => number;
  /**
   * A path as the host names it (`toHostPath`), for a store outside `<data dir>/silica`, which the
   * deployment file then names in full: a Silica (or Pi) on the host reads it, and in Docker the
   * container's own path (`/root/…`) means nothing there.
   */
  hostPath?: (path: string) => string;
  /**
   * The environment variable holding the token Silica is to require (`LAYMAN_SILICA_TOKEN`), when
   * it is set: the container overlay sets it, and natively, on loopback, the file stays tokenless.
   */
  tokenEnv?: () => string | undefined;
  now?: () => number;
}

export class StoreBusyError extends StoreError {}

export interface ScopeInfo {
  sessions: number;
  turns: number;
  /** Sessions in scope a question would refresh first. */
  behind: number;
  missing: number;
  /** The most prefixes one lookup would carry. */
  prefixes: number;
  tooWide: boolean;
  /** The store was written by an older Layman: questions work, but Update should be run. */
  outdated: boolean;
}

/** A query needs a store and there is none: Generate first. */
export class NoStoreError extends StoreError {
  constructor() {
    super('Generate the store first (Settings → Extensions → Silica).');
  }
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

const foreignFolder = (dir: string): StoreError =>
  new StoreError(`${dir} holds files that are not a Layman knowledge store; choose an empty folder.`);

export class KnowledgeGenerator {
  private running: StoreProgress | null = null;
  /** Remove deletes thousands of files without blocking the event loop, and nothing else may start meanwhile. */
  private removing = false;
  /** A query is writing the store (prepare or repair); queries take turns through `queryChain`. */
  private preparing = false;
  private queryChain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: GeneratorDeps) {
    this.now = deps.now ?? Date.now;
  }

  get progress(): StoreProgress | null {
    return this.running ? { ...this.running } : null;
  }

  /** What the Settings section shows. Reads the manifest and one grouped count; no session is read. */
  status(): StoreStatus {
    const dir = this.deps.storeDir();
    const real = realExisting(dir);
    const state = this.overlap(real) ? 'foreign' : folderState(real);
    const manifest = state === 'store' ? readManifest(real) : null;
    const entries = manifest ? Object.values(manifest.sessions).filter((e) => e.turns.length > 0) : [];
    return {
      dir,
      exists: state === 'store',
      foreign: state === 'foreign',
      sessions: entries.length,
      turns: entries.reduce((n, e) => n + e.turns.length, 0),
      files: manifest?.files ?? 0,
      bytes: manifest?.bytes ?? 0,
      generatedAt: manifest?.generatedAt ?? null,
      updatedAt: manifest?.updatedAt ?? null,
      behind: manifest ? this.behind(manifest) : 0,
      outdated: manifest ? outdated(manifest) : false,
      notes: Object.keys(manifest?.notes ?? {}).length,
      notesBehind: manifest ? notesBehind(manifest, this.notesInput()) : 0,
      running: this.progress,
    };
  }

  /** What the notes are rendered from now. */
  private notesInput(): NotesInput {
    return { notes: this.deps.notes?.() ?? [], baseUrl: this.deps.baseUrl(), noteDays: this.deps.noteDays?.() ?? 365 };
  }

  /** Sessions the store does not match: in scope and new or changed, or in the store and gone or excluded. */
  private behind(manifest: Manifest): number {
    const { scoped } = this.scoped();
    const ids = new Set(scoped.map((s) => s.id));
    // A new address base or rendering changes every concept, though no record moved.
    const moved = manifest.baseUrl !== this.deps.baseUrl() || outdated(manifest);
    const changed = scoped.filter((s) => {
      const e = manifest.sessions[s.id];
      return moved || e?.pending || isBehind(s, e);
    }).length;
    return changed + Object.keys(manifest.sessions).filter((id) => !ids.has(id)).length;
  }

  /**
   * The store folder to work on: its real path (a linked store is worked on where it is, not by
   * renaming or deleting the link), refused when it is the silica folder, holds it, or lies in
   * Silica's state, where Generate's swap and Remove would take Silica's own files with it.
   */
  private folder(): string {
    const dir = this.deps.storeDir();
    const real = realExisting(dir);
    if (this.overlap(real)) throw new StoreError(`${dir} overlaps Layman's Silica folder (${this.deps.silicaDir()}); choose another store folder.`);
    return real;
  }

  private overlap(real: string): boolean {
    const silica = realExisting(this.deps.silicaDir());
    const state = join(silica, 'state');
    return silica === real || within(silica, real) || real === state || within(real, state);
  }

  /**
   * Throws the `StoreError` Generate or Update would meet first (a folder that overlaps Silica's,
   * or that holds something else), so a caller can refuse before starting one in the background.
   */
  preflight(): void {
    const dir = this.folder();
    if (folderState(dir) === 'foreign') throw foreignFolder(this.deps.storeDir());
  }

  /** Writes the whole store from nothing, into a sibling folder renamed into place at the end. */
  async generate(onProgress?: (p: StoreProgress) => void): Promise<StoreResult> {
    return this.exclusive('generate', onProgress, (report) => this.doGenerate(report));
  }

  /**
   * Makes the store equal to the records: renders every session in scope and writes only what
   * differs, so a file Silica corrected goes back to its canonical bytes; removes what sessions
   * that are gone or excluded put there. With no store yet it is Generate.
   */
  async update(onProgress?: (p: StoreProgress) => void): Promise<StoreResult> {
    const dir = this.folder();
    const before = folderState(dir) === 'store' ? readManifest(dir) : null;
    if (!before) return this.generate(onProgress);
    return this.exclusive('update', onProgress, (report) => this.doUpdate(dir, before, report));
  }

  /** Deletes the store folder, only when it is a Layman store. Never `silica/` itself or Silica's state. */
  async remove(): Promise<{ removed: boolean }> {
    this.ensureIdle();
    const dir = this.folder();
    const state = folderState(dir);
    if (state === 'absent') return { removed: false };
    if (state !== 'store') throw new StoreError(`${dir} is not a Layman knowledge store; it was left alone.`);
    this.removing = true;
    try {
      // Asynchronous: removing a real store (18,000 files) synchronously stalled the server for a second.
      await rm(dir, { recursive: true, force: true });
    } finally {
      this.removing = false;
    }
    return { removed: true };
  }

  /**
   * A query's first step (`prepare.ts`): the sessions in its scope that are new or behind get
   * their snapshot rewritten and their new turns added; no existing concept is rewritten.
   * Queries take turns, and none runs during Generate, Update or Remove.
   */
  prepare(scope: Pick<KnowledgeScope, 'sessions' | 'from' | 'to'>): Promise<PrepareResult> {
    return this.forQuery((dir, manifest) =>
      prepareStore(
        {
          dir, manifest, sessions: listSessions(this.deps.db), settings: manifest.settings, eventsFor: this.deps.eventsFor,
          baseUrl: this.deps.baseUrl(), notes: this.notesInput(), tick,
        },
        scope,
      ),
    );
  }

  /**
   * What a scope holds in the store, for the scope bar and for refusing a question before it
   * starts: sessions and turns in it, sessions a question would refresh, chosen sessions the store
   * lacks, and the prefixes a lookup would carry. Reads the manifest and one grouped count.
   */
  scopeInfo(scope: KnowledgeScope): ScopeInfo {
    const dir = this.folder();
    const manifest = folderState(dir) === 'store' ? readManifest(dir) : null;
    if (!manifest) throw new NoStoreError();
    const p = withinFor(scope, manifest);
    const { behind } = behindInScope(listSessions(this.deps.db), manifest, manifest.settings, scope);
    return {
      sessions: p.sessionCount,
      turns: p.turnCount,
      behind: behind.length,
      missing: p.missing,
      prefixes: Math.max(p.turns.length, p.sessions.length),
      tooWide: p.tooWide,
      outdated: outdated(manifest),
    };
  }

  /** A query's repair step (`apply.ts`): writes the corrections Silica returned, under the same turn-taking as prepare. */
  repair(facts: SilicaFact[]): Promise<ApplyResult> {
    return this.forQuery(async (dir, manifest) => {
      const result = applyCorrections(dir, facts);
      if (result.bytes !== 0) writeAtomic(join(dir, MANIFEST), manifestText({ ...manifest, bytes: manifest.bytes + result.bytes }));
      return result;
    });
  }

  /** Runs a query's write on the store, one query at a time and never during Generate, Update or Remove. */
  private forQuery<T>(run: (dir: string, manifest: Manifest) => Promise<T>): Promise<T> {
    const next = this.queryChain.then(async () => {
      this.ensureIdle();
      const dir = this.folder();
      const manifest = folderState(dir) === 'store' ? readManifest(dir) : null;
      if (!manifest) throw new NoStoreError();
      this.preparing = true;
      try {
        return await run(dir, manifest);
      } finally {
        this.preparing = false;
      }
    });
    this.queryChain = next.catch(() => undefined);
    return next;
  }

  /** An operation is running (Generate, Update, Remove, or a query's prepare step). */
  get busy(): boolean {
    return this.running !== null || this.removing || this.preparing;
  }

  private ensureIdle(): void {
    if (this.preparing) throw new StoreBusyError('A question is bringing the store up to date; try again in a moment.');
    if (this.removing) throw new StoreBusyError('The store is being removed.');
    if (this.running) throw new StoreBusyError(`The store is being ${this.running.op === 'generate' ? 'generated' : 'updated'}.`);
  }

  private async exclusive(
    op: StoreOp,
    onProgress: ((p: StoreProgress) => void) | undefined,
    run: (report: (done: number, total: number) => void) => Promise<StoreResult>,
  ): Promise<StoreResult> {
    this.ensureIdle();
    this.running = { op, done: 0, total: 0 };
    try {
      return await run((done, total) => {
        this.running = { op, done, total };
        onProgress?.({ op, done, total });
      });
    } finally {
      this.running = null;
    }
  }

  /** The sessions in scope, rendered one at a time, yielding between them. */
  private async *rendered(scoped: SessionSummary[], report: (done: number, total: number) => void) {
    const baseUrl = this.deps.baseUrl();
    report(0, scoped.length);
    for (let i = 0; i < scoped.length; i++) {
      const summary = scoped[i];
      yield { id: summary.id, ...renderStored(summary, this.deps.eventsFor(summary.id), baseUrl) };
      report(i + 1, scoped.length);
      await tick();
    }
  }

  private scoped(): { settings: StoreSettings; scoped: SessionSummary[] } {
    const settings = this.deps.settings();
    return { settings, scoped: listSessions(this.deps.db).filter((s) => inStore(s, settings)) };
  }

  private async doGenerate(report: (done: number, total: number) => void): Promise<StoreResult> {
    const dir = this.folder();
    const state = folderState(dir);
    if (state === 'foreign') throw foreignFolder(dir);

    const parent = dirname(dir);
    mkdirSync(parent, { recursive: true });
    const temp = mkdtempSync(join(parent, `.${basename(dir)}.generating-`));
    const baseUrl = this.deps.baseUrl();
    let result: StoreResult;
    try {
      const { settings, scoped } = this.scoped();
      const sessions: Record<string, ManifestSession> = {};
      let files = 0;
      let bytes = 0;
      const put = (rel: string, text: string) => {
        writeAtomic(ensureInside(temp, rel), text);
        files++;
        bytes += Buffer.byteLength(text);
      };
      for await (const { id, files: rendered, entry } of this.rendered(scoped, report)) {
        sessions[id] = entry;
        for (const [rel, text] of rendered) put(rel, text);
      }
      const notes = this.notesInput();
      for (const [rel, text] of storeRoot(Object.values(sessions), notes)) put(rel, text);
      const at = this.now();
      writeAtomic(join(temp, MANIFEST), manifestText({
        v: 1, generatedAt: at, updatedAt: at, settings, baseUrl, format: RENDER_FORMAT, files, bytes, sessions, ...notesRecord(notes),
      }));
      const old = swapInto(temp, dir, state);
      if (old) await rm(old, { recursive: true, force: true });
      result = { sessions: countKept(sessions), written: files, removed: 0, unchanged: 0 };
    } catch (err) {
      await rm(temp, { recursive: true, force: true });
      throw err;
    }
    this.writeDeployment(dir);
    return result;
  }

  private async doUpdate(dir: string, before: Manifest, report: (done: number, total: number) => void): Promise<StoreResult> {
    const { settings, scoped } = this.scoped();
    const sessions: Record<string, ManifestSession> = {};
    const result: StoreResult = { sessions: 0, written: 0, removed: 0, unchanged: 0 };
    let files = 0;
    let bytes = 0;
    const put = (rel: string, text: string) => {
      if (writeIfChanged(dir, rel, text)) result.written++;
      else result.unchanged++;
      files++;
      bytes += Buffer.byteLength(text);
    };
    const drop = (rels: Iterable<string>) => {
      for (const rel of rels) if (removeStoreFile(dir, rel) !== null) result.removed++;
    };

    for await (const { id, files: rendered, entry } of this.rendered(scoped, report)) {
      sessions[id] = entry;
      for (const [rel, text] of rendered) put(rel, text);
      const old = before.sessions[id];
      if (old) drop(entryFiles(old).filter((rel) => !rendered.has(rel)));
    }
    // Sessions that are gone, switched off, or from another host with that switch off.
    for (const [id, old] of Object.entries(before.sessions)) if (!sessions[id]) drop(entryFiles(old));

    const notes = this.notesInput();
    const root = storeRoot(Object.values(sessions), notes);
    for (const [rel, text] of root) put(rel, text);
    drop(ROOT_FOLDERS.map(({ folder }) => `${folder}/index.md`).filter((rel) => !root.has(rel)));
    // Notes deleted since: the database is their source, so their files go.
    drop(Object.keys(before.notes ?? {}).map(notePath).filter((rel) => !root.has(rel)));

    writeAtomic(join(dir, MANIFEST), manifestText({
      v: 1, generatedAt: before.generatedAt, updatedAt: this.now(), settings, baseUrl: this.deps.baseUrl(), format: RENDER_FORMAT, files, bytes, sessions,
      ...notesRecord(notes),
    }));
    this.writeDeployment(dir);
    result.sessions = countKept(sessions);
    return result;
  }

  /** `<silica dir>/silica.config.yaml`: the deployment file the Silica service is started with. */
  deploymentPath(): string {
    return join(this.deps.silicaDir(), 'silica.config.yaml');
  }

  /**
   * Rewrites the deployment file of a store that exists, at startup: a token set since the store
   * was made (the container overlay) must be in the file before the Silica service starts, since
   * it refuses to listen beyond loopback without one. Writes only when the bytes differ.
   */
  refreshDeployment(): void {
    if (this.busy) return;
    const real = realExisting(this.deps.storeDir());
    if (!this.overlap(real) && folderState(real) === 'store') this.writeDeployment(real);
  }

  /** The deployment file, when its content would change, and the state folder. The store path is relative when it is inside. */
  private writeDeployment(storeDir: string): void {
    const real = realExisting(this.deps.silicaDir());
    const path = within(storeDir, real) ? relative(real, storeDir).split(sep).join('/') : this.deps.hostPath?.(storeDir) ?? storeDir;
    const text = deploymentConfig(path, this.deps.tokenEnv?.());
    writeIfDiffers(this.deploymentPath(), text);
    // Silica's state folder (the file's `state: state`), made by Layman so it is owned as Layman's own
    // files are: the compose overlay mounts it into Silica's container, which runs as the same user
    // as Layman's, and Podman refuses a missing mount source.
    mkdirSync(join(real, 'state'), { recursive: true });
  }
}

const countKept = (sessions: Record<string, ManifestSession>): number =>
  Object.values(sessions).filter((e) => e.turns.length > 0).length;

/**
 * Puts a finished temp folder where the store goes. Over an old store, the old one is moved aside
 * first and moved back if the new one cannot be put in place, so a failure never loses the store.
 * Returns the old store's folder, for the caller to delete without blocking, or null.
 */
export function swapInto(temp: string, dir: string, state: 'absent' | 'empty' | 'store', rename = renameSync): string | null {
  if (state !== 'store') {
    if (state === 'empty') rmdirSync(dir);
    rename(temp, dir);
    return null;
  }
  const old = `${temp}-old`;
  rename(dir, old);
  try {
    rename(temp, dir);
  } catch (err) {
    rename(old, dir);
    throw err;
  }
  return old;
}
