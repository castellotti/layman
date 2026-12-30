import BetterSqlite3 from 'better-sqlite3';
import { spawn } from 'child_process';
import { closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, promises as fsp, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, extname, join } from 'path';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';
import { REBUILD_FILE, listBackups, type DatabaseFile } from './backups.js';
import type { Database } from './database.js';
import { backupStamp, backupsDirOf, freeBytes, removeLeftovers } from './health.js';
import { shapeOf, withoutTriggers, type RebuildMessage, type RebuildRequest, type RebuildResult, type RebuildStage } from './rebuild-process.js';
import { PARTS, lastSwap } from './swap.js';

/**
 * Rebuilding a damaged database from what can still be read in it.
 *
 * Nothing changes until the user has seen what would be kept and lost: the work is done on a copy while
 * Layman goes on, and the result waits in `backups/` under a name no list shows. When it is chosen,
 * the supervisor stops the server, adds what was recorded since the copy (`addRecordedSince`) and swaps.
 */

/** Mirrored in packages/web/src/lib/db-rebuild.ts. */
export interface RebuildStatus {
  state: 'idle' | 'running' | 'ready' | 'failed';
  stage: 'copying' | RebuildStage | null;
  /** Of `stage`, 0 to 1. */
  done: number;
  result: RebuildResult | null;
  /** The backup that gaps were filled from. */
  backup: Pick<DatabaseFile, 'at' | 'kind'> | null;
  /** When the copy was made. */
  at: number | null;
  error: string | null;
}

const IDLE: RebuildStatus = { state: 'idle', stage: null, done: 0, result: null, backup: null, at: null, error: null };
/** The copy and the new file, with a little to spare. */
const ROOM = 2.2;
/** A result nobody chose is a whole database on the disk, and falls further behind. */
const KEEP_READY_MS = 24 * 60 * 60 * 1000;

/** Beside this file: compiled in a build, as TypeScript in development and in tests. */
function childCommand(): string[] {
  const here = fileURLToPath(import.meta.url);
  return extname(here) === '.ts'
    ? ['--import', 'tsx', join(dirname(here), 'rebuild-process.ts')]
    : [join(dirname(here), 'db', 'rebuild-process.js')];
}

function runChild(request: RebuildRequest, signal: AbortSignal, onProgress: (stage: RebuildStage, done: number) => void): Promise<RebuildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, childCommand(), {
      cwd: dirname(fileURLToPath(import.meta.url)),
      env: { ...process.env, LAYMAN_REBUILD: JSON.stringify(request) }, stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL',
    });
    let answer: RebuildMessage | null = null;
    let noise = '';
    child.stderr.on('data', (d: Buffer) => { noise = (noise + d.toString()).slice(-2000); });
    createInterface(child.stdout).on('line', (line) => {
      try {
        const m = JSON.parse(line) as RebuildMessage;
        if ('stage' in m) onProgress(m.stage, m.done);
        else answer = m;
      } catch {
        noise = (noise + line).slice(-2000);
      }
    });
    child.on('error', (err) => reject(signal.aborted ? new Error('stopped') : err));
    child.on('close', (code) => {
      if (signal.aborted) reject(new Error('stopped'));
      else if (answer && 'result' in answer) resolve(answer.result);
      else reject(new Error(answer && 'error' in answer ? answer.error : `it ended without an answer (${code ?? 'killed'})${noise ? `: ${noise.trim().split('\n').pop()}` : ''}`));
    });
  });
}

/** A copy of a database that nothing has open, with its journal. */
export async function copyClosed(dbPath: string, dest: string): Promise<void> {
  for (const part of PARTS) if (existsSync(dbPath + part)) await fsp.copyFile(dbPath + part, dest + part, constants.COPYFILE_FICLONE);
}

/**
 * The backup to fill gaps from. Only one that passed its check, and that is of this very database: one
 * from before a swap has the same row numbers for other rows.
 */
function backupFor(dbPath: string): DatabaseFile | null {
  const since = lastSwap(dbPath)?.at ?? -Infinity;
  return listBackups(dbPath).find((f) => (f.kind === 'scheduled' || f.kind === 'manual') && f.restorable && f.at > since) ?? null;
}

export class DatabaseRebuild {
  private current: RebuildStatus = IDLE;
  private abort = new AbortController();
  private job: Promise<void> | null = null;
  private file: string | null = null;
  private expiry: NodeJS.Timeout | null = null;

  constructor(private readonly dbPath: string, private readonly now: () => number = Date.now) {}

  status(): RebuildStatus {
    return this.current;
  }

  /** A copy exists that the journal must still lead on from: it may not be shortened until this is over. */
  active(): boolean {
    return this.current.state === 'running' || this.current.state === 'ready';
  }

  /** Throws at once when it cannot start. How it goes is in `status()`. */
  start({ copy, redact }: { copy: (dest: string, signal: AbortSignal) => Promise<void>; redact: boolean }): void {
    if (this.job) throw new Error('the database is already being read');
    const dir = backupsDirOf(this.dbPath);
    this.discard();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (freeBytes(dir) < statSync(this.dbPath).size * ROOM) throw new Error('not enough free disk space: it needs about twice the size of the database');
    this.abort = new AbortController();
    const { signal } = this.abort;
    const at = this.now();
    const backup = backupFor(this.dbPath);
    this.current = { ...IDLE, state: 'running', stage: 'copying', at, backup: backup && { at: backup.at, kind: backup.kind } };
    this.job = this.run(dir, at, backup, redact, copy, signal)
      .catch((err: unknown) => {
        removeLeftovers(this.dbPath, REBUILD_FILE);
        this.current = signal.aborted ? IDLE : { ...IDLE, state: 'failed', error: (err as Error).message };
        if (!signal.aborted) console.error(`[db] The database was not rebuilt: ${(err as Error).message}`);
      })
      .finally(() => { this.job = null; });
  }

  private async run(dir: string, at: number, backup: DatabaseFile | null, redact: boolean, copy: (dest: string, signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
    const source = join(dir, `layman-${backupStamp(at)}-rebuild-source.db`);
    const name = `layman-${backupStamp(at)}-rebuilding.db`;
    const out = join(dir, name);
    // Made first, so that no moment exists at which others can read them.
    for (const f of [source, out]) writeFileSync(f, '', { mode: 0o600 });
    await copy(source, signal);
    if (signal.aborted) throw new Error('stopped');
    await fsp.chmod(source, 0o600);
    const result = await runChild({ source, out, backup: backup && join(dir, backup.name), redact }, signal, (stage, done) => {
      this.current = { ...this.current, stage, done };
    });
    for (const part of PARTS) rmSync(source + part, { force: true });
    const fd = openSync(out, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    this.file = name;
    this.current = { ...this.current, state: 'ready', stage: null, done: 1, result };
    this.expiry = setTimeout(() => this.discard(), KEEP_READY_MS);
    this.expiry.unref();
    console.log(`[db] Rebuilt a copy of the database: ${result.counts.events} events, ${result.lost.events.rows} not readable. It waits to be chosen.`);
  }

  /** The finished file, by its name in `backups/`, for the swap that uses it up. */
  ready(): { name: string; result: RebuildResult } | null {
    return this.file && this.current.result ? { name: this.file, result: this.current.result } : null;
  }

  /** End it, whatever it is doing, and remove its files. */
  async cancel(): Promise<void> {
    this.abort.abort();
    await this.job;
    this.discard();
  }

  /** Remove the result. Harmless after the swap has moved it away. */
  private discard(): void {
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = null;
    this.file = null;
    this.current = IDLE;
    try {
      removeLeftovers(this.dbPath, REBUILD_FILE);
    } catch (err) {
      console.warn(`[db] Could not remove an unused rebuilt database: ${(err as Error).message}`);
    }
  }
}

/** Kept by this machine alone, so the journal does not say what changed in them. */
const LOCAL_TABLE = /^(net_|knowledge_|sync_(?!log$))/;
const JOURNALED: Record<string, { table: string; key: string }> = {
  session: { table: 'recorded_sessions', key: 'session_id' },
  event: { table: 'recorded_events', key: 'id' },
  qa: { table: 'recorded_qa', key: 'sync_id' },
  bookmark: { table: 'bookmarks', key: 'id' },
  bookmark_folder: { table: 'bookmark_folders', key: 'id' },
  highlight: { table: 'highlights', key: 'id' },
  highlight_folder: { table: 'highlight_folders', key: 'id' },
};

/**
 * Bring what was recorded after the copy was made into the rebuilt file. Every recorded write leaves a
 * line in the sync journal, whatever the sync role, so its new lines name every row to fetch. What can
 * no longer be read is left out. Neither database may be open elsewhere.
 *
 * Two connections, never ATTACH: after a read that meets damage SQLite refuses every further write of
 * the transaction, those to the other file too.
 * @returns how many rows could not be brought over.
 */
export function addRecordedSince(rebuilt: string, damaged: string, journalSeq: number): number {
  const db: Database = new BetterSqlite3(rebuilt, { fileMustExist: true });
  let old: Database | null = null;
  let failed = 0;
  try {
    old = new BetterSqlite3(damaged, { fileMustExist: true });
    db.pragma('foreign_keys = OFF');
    const from = old;
    db.transaction(() => withoutTriggers(db, () => {
      const lines: Line[] = [];
      failed += readRows(from, 'sync_log', 'WHERE seq > ? ORDER BY seq', [journalSeq], (row) => lines.push(row as unknown as Line)) ? 0 : 1;
      const addLine = writer(db, 'sync_log', 'IGNORE');
      const newest = new Map<string, Line>();
      for (const line of lines) {
        addLine(line as unknown as Row);
        newest.set(`${line.kind}:${line.entity_id}`, line);
      }

      const tables = new Map(Object.entries(JOURNALED).map(([kind, { table, key }]) => [kind, {
        table, key,
        remove: db.prepare(`DELETE FROM ${table} WHERE ${key} = ?`),
        taken: db.prepare(`SELECT 1 FROM ${table} WHERE rowid = ?`),
        add: writer(db, table, 'IGNORE'),
      }]));
      const removeEvents = db.prepare('DELETE FROM recorded_events WHERE session_id = ?');
      const removeQa = db.prepare('DELETE FROM recorded_qa WHERE session_id = ?');
      for (const { kind, entity_id: id, op } of newest.values()) {
        const t = tables.get(kind);
        if (!t) continue;
        if (op === 'delete') {
          t.remove.run(id);
          if (kind === 'session') { removeEvents.run(id); removeQa.run(id); }
          continue;
        }
        let row: Row | undefined;
        // Unreadable: the row as it was at the copy stays.
        if (!readRows(from, t.table, `WHERE ${t.key} = ?`, [id], (r) => { row = r; })) failed++;
        if (!row) continue;
        t.remove.run(id);
        if (t.taken.get(row._rowid)) row._rowid = null;
        if (kind === 'qa') row.id = row._rowid;
        t.add(row);
      }

      for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]) {
        if (!LOCAL_TABLE.test(table)) continue;
        const rows: Row[] = [];
        // Read to its end it is right as it is, deletions included.
        if (readRows(from, table, 'NOT INDEXED', [], (r) => rows.push(r))) db.prepare(`DELETE FROM "${table}"`).run();
        const put = writer(db, table, 'REPLACE');
        for (const row of rows) put(row);
      }
    }))();
  } finally {
    old?.close();
    db.close();
  }
  return failed;
}

interface Line { seq: number; kind: string; entity_id: string; op: string }
type Row = Record<string, unknown>;

/** Hands over each row with its rowid as `_rowid`. False when the damage ended it early. */
function readRows(db: Database, table: string, rest: string, args: unknown[], onRow: (row: Row) => void): boolean {
  try {
    for (const row of db.prepare(`SELECT rowid AS _rowid, * FROM "${table}" ${rest}`).iterate(...args)) onRow(row as Row);
    return true;
  } catch {
    return false;
  }
}

/** Writes such a row, with whatever columns the two databases share. */
function writer(db: Database, table: string, conflict: 'IGNORE' | 'REPLACE'): (row: Row) => void {
  const { columns, alias } = shapeOf(db, table);
  const names = columns.map((c) => c.name);
  const into = alias < 0 ? ['_rowid', ...names] : names;
  const insert = db.prepare(`INSERT OR ${conflict} INTO "${table}" (${into.map((n) => (n === '_rowid' ? 'rowid' : `"${n}"`)).join(', ')}) VALUES (${into.map(() => '?').join(', ')})`);
  return (row) => { insert.run(...into.map((n) => row[n] ?? null)); };
}
