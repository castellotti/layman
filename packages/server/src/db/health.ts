import { EventEmitter } from 'events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { Database } from './database.js';

/**
 * Finding and mending a damaged database.
 *
 * SQLite damage comes in two kinds that need opposite handling:
 *
 * - **An index disagrees with its table.** An index holds nothing of its own, so `REINDEX` rebuilds
 *   it from the table and removes no record. Layman does this by itself, after a copy of the file.
 *   Where an index lists rows its table does not have, those records may have been lost *before*
 *   the repair; the rebuild erases that trace, so it is counted first (`missingRows`) and said.
 * - **Anything else** (a table's own pages, or a unique index whose table holds duplicates). A repair
 *   has to choose what to keep, so Layman changes nothing and tells the user (`damaged`).
 *
 * This exists because one missing entry in one index of the sync journal made compaction throw
 * from a timer, which ended the process; Docker restarted it, and it died again every ten minutes.
 */

/** Mirrored in packages/web/src/lib/ws-protocol.ts. */
export interface DbHealth {
  /** `repaired`: indexes were rebuilt and the database is sound. `damaged`: it needs the user. */
  state: 'unchecked' | 'ok' | 'repaired' | 'damaged';
  /** When it was last checked (ms), or null. */
  checkedAt: number | null;
  /** What the check found, in SQLite's words: before the repair for `repaired`. At most 20. */
  problems: string[];
  /** The indexes rebuilt, for `repaired`. */
  indexes: string[];
  /** Rows the rebuilt indexes listed that their tables did not have: records that may be lost. */
  missingRows: number;
  /** The copy made before a repair was tried, or null. A host path when sent to a browser. */
  backup: string | null;
  /** Why it was not mended, for `damaged`. */
  detail: string | null;
  /** The user closed the notice about this result. */
  dismissed: boolean;
}

const UNCHECKED: DbHealth = {
  state: 'unchecked', checkedAt: null, problems: [], indexes: [], missingRows: 0, backup: null, detail: null, dismissed: false,
};

/** A startup check reads the whole file (about 4 s for 750 MB through a bind mount), so once a day. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A reported error can recur every second while the check finds nothing, and a check blocks for seconds. */
const REPORT_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_FINDINGS = 100;
const MAX_KEPT = 20;
/** `integrity_check` stops at MAX_FINDINGS, so a later index can hide behind an earlier one. */
const MAX_PASSES = 5;
const KEEP_BACKUPS = 2;
/** A failing timer can run every second; its log line need not. */
const LOG_EVERY_MS = 10 * 60 * 1000;
export const BACKUP_TMP = /^layman-\d{8}T\d{6}Z-(before-repair|records-missing)\.db\.tmp$/;
const BACKUP_NAME = /^layman-\d{8}T\d{6}Z-before-repair\.db$/;

/** SQLite says the file itself is wrong (SQLITE_CORRUPT and its extended codes, SQLITE_NOTADB). */
export function isCorruption(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB');
}

const INDEX_FINDINGS = [
  /^wrong # of entries in index (.+)$/,
  /^row \d+ missing from index (.+)$/,
  /^row \d+ values differ from index (.+)$/,
];

/** The index a finding is about, when rebuilding that index mends it; null for anything else. */
export function repairableIndex(finding: string): string | null {
  for (const re of INDEX_FINDINGS) {
    const m = re.exec(finding);
    if (m) return m[1];
  }
  return null;
}

/** An index or table name as an SQL identifier. */
export const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** What `integrity_check` found; empty when sound. A check that itself fails on damage is a finding. */
export function findProblems(db: Database): string[] {
  try {
    const rows = db.pragma(`integrity_check(${MAX_FINDINGS})`) as Array<{ integrity_check: string }>;
    return rows.map((r) => r.integrity_check).filter((m) => m !== 'ok');
  } catch (err) {
    if (isCorruption(err)) return [(err as Error).message];
    throw err;
  }
}

/**
 * How many rows the indexes list that their tables do not have. Several indexes of one table miss
 * the same rows, so each table counts its worst. Reads every index and table once.
 */
export function countMissingRows(db: Database): number {
  const indexes = db.prepare("SELECT name, tbl_name AS tbl FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string; tbl: string }>;
  const perTable = new Map<string, number>();
  for (const { name, tbl } of indexes) {
    const { n } = db.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT rowid FROM ${quote(tbl)} INDEXED BY ${quote(name)}
         EXCEPT SELECT rowid FROM ${quote(tbl)} NOT INDEXED)`,
    ).get() as { n: number };
    perTable.set(tbl, Math.max(perTable.get(tbl) ?? 0, n));
  }
  return [...perTable.values()].reduce((a, b) => a + b, 0);
}

export interface BackupOptions {
  /** A copy that must not be pruned: the one the last result names. */
  keep: string | null;
  /** The copy is evidence of lost records: named apart, and never pruned. */
  evidence: boolean;
}

export interface DatabaseHealthOptions {
  dbPath: string;
  now?: () => number;
  /** Replaced in tests. */
  backup?: (dbPath: string, now: number, opts: BackupOptions) => string;
}

// A file of its own: the database is the one place this must not depend on.
const statePathOf = (dbPath: string) => join(dirname(dbPath), 'db-health.json');

/** Where copies made before a repair and databases set aside (`swap.ts`) are kept. */
export const backupsDirOf = (dbPath: string) => join(dirname(dbPath), 'backups');
/** The time in their names: `20260102T030405Z`. */
export const backupStamp = (now: number) => new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

function writeState(path: string, health: DbHealth): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(health, null, 2));
  renameSync(tmp, path);
}

/** Make the next `attach` check whatever the last check's age: start-up itself met damage. */
export function requireCheck(dbPath: string): void {
  const path = statePathOf(dbPath);
  const kept = loadState(path);
  if (kept.state !== 'unchecked') writeState(path, { ...kept, checkedAt: 0 });
}

/** Forget the last check: another file is in the database's place. */
export function resetHealth(dbPath: string): void {
  rmSync(statePathOf(dbPath), { force: true });
}

/** Emits `changed` with the new `DbHealth`. */
export class DatabaseHealth extends EventEmitter {
  private db: Database | null = null;
  private health: DbHealth;
  private lastReportAt = -Infinity;
  private readonly statePath: string;
  private readonly now: () => number;
  private readonly backup: NonNullable<DatabaseHealthOptions['backup']>;
  private readonly loggedAt = new Map<string, number>();

  constructor(private readonly opts: DatabaseHealthOptions) {
    super();
    this.statePath = statePathOf(opts.dbPath);
    this.now = opts.now ?? Date.now;
    this.backup = opts.backup ?? backupDatabase;
    this.health = loadState(this.statePath);
  }

  get(): DbHealth {
    return this.health;
  }

  /**
   * Called with the database just opened, before migrations or any other statement, since those
   * would throw on the same damage and end the process at every start.
   */
  attach(db: Database): void {
    this.db = db;
    const { state, checkedAt } = this.health;
    const age = checkedAt === null ? Infinity : this.now() - checkedAt;
    if (state === 'damaged' || age < 0 || age >= CHECK_INTERVAL_MS) this.checkQuietly();
  }

  /**
   * Check now, and rebuild any index that disagrees with its table. Synchronous on purpose: on a
   * connection of its own the check would hold a read lock for seconds, and a write that waited too
   * long for it would be dropped. Throws when the check could not run (busy, I/O), which is no
   * answer about the file: the last result stands.
   */
  check(): DbHealth {
    const db = this.db;
    if (!db) throw new Error('the database is not open');
    if (db.inTransaction) throw new Error('the database is in use');
    this.set(this.examine(db));
    return this.health;
  }

  private checkQuietly(): void {
    try {
      this.check();
    } catch (err) {
      console.warn(`[db] Could not check the database: ${(err as Error).message}`);
    }
  }

  /**
   * Tell this object about an error met anywhere. True when it was corruption: a check then runs
   * once the caller is done, at most every ten minutes, unless the damage is known to need the user.
   */
  report(err: unknown, where: string): boolean {
    if (!isCorruption(err)) return false;
    const now = this.now();
    if (now - (this.loggedAt.get(where) ?? -Infinity) >= LOG_EVERY_MS) {
      this.loggedAt.set(where, now);
      console.error(`[db] ${where}: ${(err as Error).message} (${(err as { code: string }).code})`);
    }
    if (this.health.state === 'damaged' || now - this.lastReportAt < REPORT_COOLDOWN_MS) return true;
    this.lastReportAt = now;
    setImmediate(() => this.checkQuietly());
    return true;
  }

  /** Run background work whose failure must not end the process. */
  guard(where: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      if (!this.report(err, where)) console.error(`[db] ${where} failed:`, err);
    }
  }

  /** @param checkedAt the result the user closed: a newer one they have not seen stays on show. */
  dismiss(checkedAt: number): DbHealth {
    if (this.health.checkedAt === checkedAt && !this.health.dismissed) this.set({ ...this.health, dismissed: true });
    return this.health;
  }

  private examine(db: Database): DbHealth {
    let problems = findProblems(db);
    const checkedAt = this.now();
    if (problems.length === 0) {
      // A repair the user has not seen yet stays on show, whatever later checks say.
      if (this.health.state === 'repaired' && !this.health.dismissed) return { ...this.health, checkedAt };
      return { ...UNCHECKED, state: 'ok', checkedAt };
    }

    const found = problems.slice(0, MAX_KEPT);
    const rebuilt = new Set<string>();
    const same = this.health.state === 'damaged' && this.health.problems.join('\n') === found.join('\n');
    let missingRows = 0;
    const damaged = (detail: string, backup: string | null = null): DbHealth => {
      console.error(`[db] The database is damaged and was not repaired: ${detail} First finding: ${found[0]}`);
      return {
        state: 'damaged', checkedAt, problems: found, indexes: [...rebuilt], missingRows,
        backup: backup ?? (same ? this.health.backup : null), detail, dismissed: same && this.health.dismissed,
      };
    };

    if (problems.some((p) => repairableIndex(p) === null)) {
      return damaged('The damage is not limited to indexes, so a repair has to choose what to keep.');
    }

    try {
      missingRows = countMissingRows(db);
    } catch (err) {
      return damaged(`Its indexes could not be compared with their tables: ${(err as Error).message}.`);
    }

    let backup: string;
    try {
      // A repair that failed is tried again at every start: the copy from the first try still stands.
      const kept = this.health.backup;
      backup = same && kept !== null && existsSync(kept)
        ? kept
        : this.backup(this.opts.dbPath, checkedAt, { keep: kept, evidence: missingRows > 0 });
    } catch (err) {
      return damaged(`Its indexes can be rebuilt, but the copy made first failed: ${(err as Error).message}.`);
    }

    for (let pass = 0; problems.length > 0; pass++) {
      const names = problems.map(repairableIndex);
      if (pass === MAX_PASSES || names.includes(null)) {
        return damaged('Rebuilding its indexes did not mend all of it.', backup);
      }
      try {
        for (const name of new Set(names as string[])) {
          db.exec(`REINDEX ${quote(name)}`);
          rebuilt.add(name);
        }
      } catch (err) {
        return damaged(`Rebuilding an index failed: ${(err as Error).message}.`, backup);
      }
      problems = findProblems(db);
    }

    const indexes = [...rebuilt];
    const lost = missingRows > 0 ? ` ${missingRows} row(s) they listed were already missing from their tables.` : '';
    console.log(`[db] Repaired the database: rebuilt ${indexes.join(', ')}.${lost} Copy from before: ${backup}`);
    return { state: 'repaired', checkedAt, problems: found, indexes, missingRows, backup, detail: null, dismissed: false };
  }

  private set(health: DbHealth): void {
    this.health = health;
    try {
      writeState(this.statePath, health);
    } catch (err) {
      console.warn(`[db] Could not save the database check: ${(err as Error).message}`);
    }
    this.emit('changed', health);
  }
}

function loadState(path: string): DbHealth {
  try {
    const kept = JSON.parse(readFileSync(path, 'utf-8')) as Partial<DbHealth>;
    if (!['ok', 'repaired', 'damaged'].includes(kept.state as string) || typeof kept.checkedAt !== 'number') return UNCHECKED;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
    return {
      state: kept.state as DbHealth['state'],
      checkedAt: kept.checkedAt,
      problems: strings(kept.problems),
      indexes: strings(kept.indexes),
      missingRows: typeof kept.missingRows === 'number' ? kept.missingRows : 0,
      backup: typeof kept.backup === 'string' ? kept.backup : null,
      detail: typeof kept.detail === 'string' ? kept.detail : null,
      dismissed: kept.dismissed === true,
    };
  } catch {
    return UNCHECKED;
  }
}

/**
 * Free space, never overstated. `bavail` counts fragments, whose size Node 22 does not report: on
 * Docker Desktop's mounts `bsize` is 1 MiB and a fragment 4 KiB, so `bavail * bsize` is 256 times
 * too much.
 */
export function freeBytes(dir: string, stat: (dir: string) => { bavail: number; bsize: number; frsize?: number } = statfsSync): number {
  const fs = stat(dir);
  return fs.bavail * (fs.frsize ?? Math.min(fs.bsize, 4096));
}

/** Room for a copy of a database of this size, with some to spare. */
export function requireRoom(dir: string, bytes: number): void {
  if (freeBytes(dir) < bytes * 1.5) throw new Error('not enough free disk space');
}

/** Remove from `backups/` the copies that a stop or a crash left behind: each caller only its own, since another may be at work. */
export function removeLeftovers(dbPath: string, name: RegExp): void {
  const dir = backupsDirOf(dbPath);
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) if (name.test(f)) rmSync(join(dir, f), { force: true });
}

/**
 * Copy the database into `backups/` beside it, keeping the newest `KEEP_BACKUPS` of the copies made
 * here (never a file of another name, nor evidence of lost records). The byte copy keeps the damage
 * as evidence, which `VACUUM INTO` would not. It is consistent because the caller holds the only
 * connection that writes and is outside a transaction. That is also why it is safe at all: closing
 * any handle on the file drops this process's POSIX locks on it, so this must never run inside a
 * transaction.
 */
export function backupDatabase(dbPath: string, now: number, { keep, evidence }: BackupOptions): string {
  const dir = backupsDirOf(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Left by a copy that was killed part way.
  removeLeftovers(dbPath, BACKUP_TMP);
  requireRoom(dir, statSync(dbPath).size);

  const stamp = backupStamp(now);
  const dest = join(dir, `layman-${stamp}-${evidence ? 'records-missing' : 'before-repair'}.db`);
  const tmp = `${dest}.tmp`;
  try {
    copyFileSync(dbPath, tmp);
    chmodSync(tmp, 0o600);
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }

  const old = readdirSync(dir).filter((f) => BACKUP_NAME.test(f)).sort().slice(0, -KEEP_BACKUPS);
  for (const f of old) if (join(dir, f) !== keep) rmSync(join(dir, f), { force: true });
  return dest;
}
