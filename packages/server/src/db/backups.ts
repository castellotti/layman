import { execFile } from 'child_process';
import { closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, promises as fsp, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import type { Database } from './database.js';
import { BACKUP_TMP, backupsDirOf, backupStamp, removeLeftovers, requireRoom, type DatabaseHealth } from './health.js';
import { PARTS, lastSwap, undoable, validCounts, type RecordedCounts } from './swap.js';

/**
 * Backups worth restoring: made while the database is sound, and checked before they count.
 *
 * The copy uses SQLite's online backup on Layman's one connection. It copies a few pages a turn, so
 * hooks are answered in between, and a write made meanwhile reaches the copy too. (On a connection of
 * its own, each write would start the copy again.) The check reads the copy, never the live file, in a
 * process of its own. A copy has its final name only once it passed, so the name says that it is sound.
 */

/** Mirrored in packages/web/src/lib/db-backups.ts. */
export type BackupKind =
  /** Made here, and checked. */
  | 'scheduled' | 'manual'
  /** Made or moved because something was wrong (`health.ts`, `swap.ts`). */
  | 'before-repair' | 'records-missing' | 'damaged' | 'before-undo' | 'before-restore'
  /** Put there by somebody else. */
  | 'other';

export interface DatabaseFile {
  name: string;
  kind: BackupKind;
  at: number;
  bytes: number;
  /** Restore may be asked for: it is no evidence of damage, and lies there whole. It is checked again first. */
  restorable: boolean;
  /** Undo would put this one back. */
  undo: boolean;
  /** What it holds, when it was counted. */
  counts: RecordedCounts | null;
}

export const BACKUP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const KEEP_SCHEDULED = 2;
const FIRST_LOOK_MS = 5 * 60 * 1000;
const LOOK_EVERY_MS = 60 * 60 * 1000;
/** After a failure: each try writes the whole database. */
const RETRY_MS = 6 * 60 * 60 * 1000;

const NAME = /^layman-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-(scheduled|manual|before-repair|records-missing|damaged|before-undo|before-restore)(?:-\d+)?\.db$/;
const OTHER_NAME = /^layman-[\w-]+\.db$/;
/** A copy that a restore was about to put in place: nobody's backup. */
const RESTORING = /^layman-\d{8}T\d{6}Z-restoring\.db/;
const TMP = /^layman-\d{8}T\d{6}Z-(scheduled|manual)\.db\.tmp/;
/** The copy that a rebuild reads, and the file it makes (`rebuild.ts`). */
export const REBUILD_FILE = /^layman-\d{8}T\d{6}Z-(rebuild-source|rebuilding)\.db/;
const RESTORABLE = new Set<BackupKind>(['scheduled', 'manual', 'before-undo', 'before-restore']);

const notesPathOf = (dbPath: string) => join(dirname(dbPath), 'db-backups.json');

interface Notes {
  /** What each backup holds, by its name. */
  counts: Record<string, RecordedCounts>;
  /** When records were last found missing. Outlives the copy that says so, which the user may delete. */
  missingAt: number | null;
}

function loadNotes(dbPath: string): Notes {
  try {
    const kept = JSON.parse(readFileSync(notesPathOf(dbPath), 'utf-8')) as Partial<Notes> | null;
    return {
      counts: Object.fromEntries(Object.entries(kept?.counts ?? {}).filter(([, c]) => validCounts(c))),
      missingAt: typeof kept?.missingAt === 'number' ? kept.missingAt : null,
    };
  } catch {
    return { counts: {}, missingAt: null };
  }
}

function saveNotes(dbPath: string, notes: Notes): void {
  const path = notesPathOf(dbPath);
  writeFileSync(`${path}.tmp`, JSON.stringify(notes, null, 2));
  renameSync(`${path}.tmp`, path);
}

/** What a database in `backups/` is, by its name. */
export const kindOf = (name: string) => (NAME.exec(name)?.[7] ?? 'other') as BackupKind;

/** Remove a database file, with its journal. */
export function removeDatabase(path: string): void {
  for (const part of PARTS) rmSync(path + part, { force: true });
}

/** Have a finished file on the disk before a swap puts it in the database's place. */
export function syncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Every database kept in `backups/`, newest first. */
export function listBackups(dbPath: string): DatabaseFile[] {
  const dir = backupsDirOf(dbPath);
  if (!existsSync(dir)) return [];
  const names = new Set(readdirSync(dir));
  const { counts } = loadNotes(dbPath);
  const last = lastSwap(dbPath);
  const undo = undoable(dbPath);
  const files: DatabaseFile[] = [];
  for (const name of names) {
    if (!OTHER_NAME.test(name) || RESTORING.test(name) || REBUILD_FILE.test(name)) continue;
    try {
      const stat = statSync(join(dir, name));
      if (!stat.isFile()) continue;
      const m = NAME.exec(name);
      const kind = kindOf(name);
      const parts = PARTS.filter((part) => names.has(name + part));
      files.push({
        name, kind,
        at: m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : Math.round(stat.mtimeMs),
        bytes: parts.reduce((sum, part) => sum + statSync(join(dir, name + part)).size, 0),
        restorable: RESTORABLE.has(kind) && parts.length === 1,
        undo: undo?.file === name,
        counts: counts[name] ?? (last?.file === name ? last.counts : null),
      });
    } catch {
      // Deleted meanwhile.
    }
  }
  return files.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
}

/** Delete one of `listBackups`, by its name there. */
export function deleteBackup(dbPath: string, name: string): void {
  const file = listBackups(dbPath).find((f) => f.name === name);
  if (!file) throw new Error('there is no such backup');
  if (file.kind === 'records-missing') {
    // First: `prune` spares the backups from before this, also once the file is gone.
    const notes = loadNotes(dbPath);
    saveNotes(dbPath, { ...notes, missingAt: Math.max(file.at, notes.missingAt ?? file.at) });
  }
  removeDatabase(join(backupsDirOf(dbPath), name));
}

/** Remove the copy of a restore that did not happen: it holds a whole database, and no list shows it. Never throws. */
export function discardRestoreCopy(dbPath: string): void {
  try {
    removeLeftovers(dbPath, RESTORING);
  } catch (err) {
    console.warn(`[db] Could not remove the copy made for a restore: ${(err as Error).message}`);
  }
}

/** Copy the open database, page by page as it is, damage included, while the server goes on. */
export async function copyOpen(db: Database, dest: string, signal: AbortSignal): Promise<void> {
  await db.backup(dest, {
    progress() {
      if (signal.aborted) throw new Error('stopped');
      // SQLite's own suggestion: a turn of 1,000 pages held the server for 50 ms in Docker, 100 for 10.
      return 100;
    },
  });
}

/** Runs as text: the server is bundled into one file, which has no second one to start. */
const CHECK = `
const [, sqlite, file] = process.argv;
const Database = require(sqlite);
const answer = (a) => process.stdout.write(JSON.stringify(a));
const db = new Database(file, { readonly: true, fileMustExist: true });
try {
  const problems = db.pragma('integrity_check(20)').map((r) => r.integrity_check).filter((m) => m !== 'ok');
  const count = (table) => db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' NOT INDEXED').get().n;
  answer({ problems, counts: problems.length ? null : { sessions: count('recorded_sessions'), events: count('recorded_events') } });
} catch (err) {
  answer({ problems: [err.message], counts: null });
} finally {
  db.close();
}`;

interface Checked { problems: string[]; counts: RecordedCounts | null }

/**
 * Check a database file that nothing has open. Rejects when aborted, or when no check could be made.
 * A process and not a worker thread: a thread cannot be ended inside `integrity_check`, and a stop would
 * wait for it past the 10 seconds that Docker gives.
 */
export function checkFile(file: string, signal?: AbortSignal): Promise<Checked> {
  return new Promise((resolve, reject) => {
    const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
    execFile(process.execPath, ['-e', CHECK, sqlite, file], { signal, killSignal: 'SIGKILL' }, (err, stdout) => {
      if (signal?.aborted) return reject(new Error('stopped'));
      try {
        resolve(JSON.parse(stdout) as Checked);
      } catch {
        reject(new Error(`the check ended without an answer${err ? `: ${err.message.trim().split('\n').pop()}` : ''}`));
      }
    });
  });
}

/**
 * A copy of a backup, checked, for `restoreBackup` to put in the database's place. The backup itself
 * stays: the restored database may be damaged again. Returns the copy's name in `backups/`.
 */
export async function prepareRestore(dbPath: string, name: string, { now = Date.now(), signal }: { now?: number; signal?: AbortSignal } = {}): Promise<string> {
  const from = listBackups(dbPath).find((f) => f.name === name);
  if (!from?.restorable) throw new Error('there is no such backup to restore');
  const dir = backupsDirOf(dbPath);
  removeLeftovers(dbPath, RESTORING);
  requireRoom(dir, from.bytes);
  const copy = `layman-${backupStamp(now)}-restoring.db`;
  const path = join(dir, copy);
  try {
    await fsp.copyFile(join(dir, name), path, constants.COPYFILE_FICLONE);
    await fsp.chmod(path, 0o600);
    const { problems } = await checkFile(path, signal);
    if (problems.length > 0) throw new Error(`that backup is damaged (${problems[0]}).`);
    syncFile(path);
    return copy;
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  }
}

export interface BackupsState {
  /** One is being made: copying, then checking. */
  running: boolean;
  /** Why the last try failed, or null. */
  error: string | null;
}

export interface DatabaseBackupsOptions {
  db: Database;
  dbPath: string;
  health: Pick<DatabaseHealth, 'get' | 'report'>;
  /** Whether to make them by itself. */
  scheduled: () => boolean;
  now?: () => number;
}

export class DatabaseBackups {
  private job: Promise<DatabaseFile> | null = null;
  private abort = new AbortController();
  private stopped = false;
  private failedAt = -Infinity;
  private error: string | null = null;
  private timers: NodeJS.Timeout[] = [];
  private readonly now: () => number;

  constructor(private readonly opts: DatabaseBackupsOptions) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    try {
      this.sweep();
    } catch (err) {
      console.warn(`[db] Could not remove unfinished backups: ${(err as Error).message}`);
    }
    const look = () => void this.runDue();
    this.timers = [setTimeout(look, FIRST_LOOK_MS), setInterval(look, LOOK_EVERY_MS)];
  }

  /** Ends a backup in progress. After this nothing here touches the database or its folder. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    await this.cancel();
  }

  state(): BackupsState {
    return { running: this.job !== null, error: this.error };
  }

  /** Make a scheduled backup when one is due. Never throws: the state says why it failed. */
  async runDue(): Promise<void> {
    if (this.stopped || this.job || !this.opts.scheduled() || this.opts.health.get().state === 'damaged') return;
    const now = this.now();
    if (now - this.failedAt < RETRY_MS) return;
    try {
      // A date in the future is from a clock that was wrong: going by it, one would be due every hour.
      const newest = listBackups(this.opts.dbPath).find((f) => f.kind === 'scheduled' && f.at <= now);
      // One from before a change of the database says nothing about the one in use.
      const changedAt = lastSwap(this.opts.dbPath)?.at ?? -Infinity;
      if (newest && (newest.at > changedAt || changedAt > now) && now - newest.at < BACKUP_INTERVAL_MS) return;
      await this.make('scheduled');
    } catch {
      // Logged, and kept in `error`.
    }
  }

  /** Throws at once when one cannot be started; rejects when it was not made. */
  make(kind: 'scheduled' | 'manual'): Promise<DatabaseFile> {
    if (this.stopped) throw new Error('Layman is stopping');
    if (this.job) throw new Error('a backup is already being made');
    if (this.opts.health.get().state === 'damaged') throw new Error('the database is damaged, so a backup of it would be too');
    this.abort = new AbortController();
    const { signal } = this.abort;
    this.job = this.run(kind, signal).then(
      (file) => {
        this.error = null;
        this.failedAt = -Infinity;
        return file;
      },
      (err: unknown) => {
        if (!signal.aborted) {
          this.error = (err as Error).message;
          this.failedAt = this.now();
          if (!this.opts.health.report(err, 'Backing up the database')) console.warn(`[db] No backup was made: ${this.error}`);
        }
        throw err;
      },
    ).finally(() => { this.job = null; });
    return this.job;
  }

  /** Delete every kept database and unfinished copy, and end a backup in progress: each may hold what is to go. */
  async deleteAll(): Promise<number> {
    await this.cancel();
    const files = listBackups(this.opts.dbPath);
    for (const f of files) deleteBackup(this.opts.dbPath, f.name);
    this.sweep();
    return files.length;
  }

  /** Remove every copy that was never finished. Only while none is being made (a rebuild ends before a server starts or a purge deletes). */
  private sweep(): void {
    for (const name of [TMP, RESTORING, BACKUP_TMP, REBUILD_FILE]) removeLeftovers(this.opts.dbPath, name);
  }

  private async cancel(): Promise<void> {
    this.abort.abort();
    await this.job?.catch(() => {});
  }

  private async run(kind: 'scheduled' | 'manual', signal: AbortSignal): Promise<DatabaseFile> {
    const { db, dbPath } = this.opts;
    const dir = backupsDirOf(dbPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    removeLeftovers(dbPath, TMP);
    requireRoom(dir, statSync(dbPath).size);

    const name = `layman-${backupStamp(this.now())}-${kind}.db`;
    const tmp = join(dir, `${name}.tmp`);
    try {
      writeFileSync(tmp, '', { mode: 0o600 });
      await copyOpen(db, tmp, signal);
      const { problems, counts } = await checkFile(tmp, signal);
      if (signal.aborted) throw new Error('stopped');
      if (problems.length > 0) {
        // The pages were copied as they are, so the database has the same damage: have it checked.
        throw Object.assign(new Error(`the copy is damaged, so the database is too: ${problems[0]}`), { code: 'SQLITE_CORRUPT' });
      }
      renameSync(tmp, join(dir, name));
      if (counts) this.saveCounts(name, counts);
    } catch (err) {
      removeDatabase(tmp);
      throw err;
    }
    if (kind === 'scheduled') this.prune();
    console.log(`[db] Backed up the database: ${join(dir, name)}`);
    return listBackups(dbPath).find((f) => f.name === name)!;
  }

  /**
   * Keep the newest scheduled backups. Those from before the database was changed, or was found to
   * have lost records, stay until the user deletes them: a backup of what came after is no
   * replacement for the history they hold. After a clock that was ahead, a date in the future keeps
   * more than two for a while, and never counts as one of them.
   */
  private prune(): void {
    const { dbPath } = this.opts;
    const files = listBackups(dbPath);
    const now = this.now();
    const since = Math.max(lastSwap(dbPath)?.at ?? -Infinity, loadNotes(dbPath).missingAt ?? -Infinity, ...files.filter((f) => f.kind === 'records-missing').map((f) => f.at));
    for (const f of files.filter((b) => b.kind === 'scheduled' && b.at > since && b.at <= now).slice(KEEP_SCHEDULED)) deleteBackup(dbPath, f.name);
  }

  private saveCounts(name: string, counts: RecordedCounts): void {
    const { dbPath } = this.opts;
    try {
      const here = new Set(listBackups(dbPath).map((f) => f.name));
      const notes = loadNotes(dbPath);
      const kept = Object.entries(notes.counts).filter(([n]) => here.has(n));
      saveNotes(dbPath, { ...notes, counts: Object.fromEntries([...kept, [name, counts]]) });
    } catch (err) {
      console.warn(`[db] Could not save what the backup holds: ${(err as Error).message}`);
    }
  }
}
