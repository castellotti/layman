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
 *   it from the table and nothing can be lost. Layman does this by itself, after a copy of the file.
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
  /** The copy made before a repair was tried, or null. A host path when sent to a browser. */
  backup: string | null;
  /** Why it was not mended, for `damaged`. */
  detail: string | null;
  /** The user closed the notice about this result. */
  dismissed: boolean;
}

const UNCHECKED: DbHealth = {
  state: 'unchecked', checkedAt: null, problems: [], indexes: [], backup: null, detail: null, dismissed: false,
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

export interface DatabaseHealthOptions {
  dbPath: string;
  now?: () => number;
  /** Replaced in tests. */
  backup?: (dbPath: string, now: number) => string;
}

/** Emits `changed` with the new `DbHealth`. */
export class DatabaseHealth extends EventEmitter {
  private db: Database | null = null;
  private health: DbHealth;
  private lastReportAt = -Infinity;
  private readonly statePath: string;
  private readonly now: () => number;
  private readonly backup: (dbPath: string, now: number) => string;

  constructor(private readonly opts: DatabaseHealthOptions) {
    super();
    // A file of its own: the database is the one place this must not depend on.
    this.statePath = join(dirname(opts.dbPath), 'db-health.json');
    this.now = opts.now ?? Date.now;
    this.backup = opts.backup ?? backupDatabase;
    this.health = this.load();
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
    if (state === 'damaged' || age < 0 || age >= CHECK_INTERVAL_MS) this.check();
  }

  /**
   * Check now, and rebuild any index that disagrees with its table. Synchronous on purpose: on a
   * connection of its own the check would hold a read lock for seconds, and a write that waited too
   * long for it would be dropped.
   */
  check(): DbHealth {
    const db = this.db;
    if (!db || db.inTransaction) return this.health;
    try {
      this.set(this.examine(db));
    } catch (err) {
      // Not an answer about the file (busy, I/O): keep the last one.
      console.warn(`[db] Could not check the database: ${(err as Error).message}`);
    }
    return this.health;
  }

  /**
   * Tell this object about an error met anywhere. True when it was corruption: a check then runs
   * once the caller is done, at most every ten minutes, unless the damage is known to need the user.
   */
  report(err: unknown, where: string): boolean {
    if (!isCorruption(err)) return false;
    const now = this.now();
    if (this.health.state === 'damaged' || now - this.lastReportAt < REPORT_COOLDOWN_MS) return true;
    console.error(`[db] ${where}: ${(err as Error).message} (${(err as { code: string }).code}). Checking the database.`);
    this.lastReportAt = now;
    setImmediate(() => this.check());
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

  dismiss(): DbHealth {
    if (!this.health.dismissed) this.set({ ...this.health, dismissed: true });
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
    const damaged = (detail: string, backup: string | null): DbHealth => {
      const same = this.health.state === 'damaged' && this.health.problems.join('\n') === found.join('\n');
      console.error(`[db] The database is damaged and was not repaired: ${detail} First finding: ${found[0]}`);
      return {
        state: 'damaged', checkedAt, problems: found, indexes: [...rebuilt],
        backup: backup ?? (same ? this.health.backup : null), detail, dismissed: same && this.health.dismissed,
      };
    };

    if (problems.some((p) => repairableIndex(p) === null)) {
      return damaged('The damage is not limited to indexes, so a repair has to choose what to keep.', null);
    }

    let backup: string;
    try {
      backup = this.backup(this.opts.dbPath, checkedAt);
    } catch (err) {
      return damaged(`Its indexes can be rebuilt, but the copy made first failed: ${(err as Error).message}.`, null);
    }

    for (let pass = 0; problems.length > 0; pass++) {
      const names = problems.map(repairableIndex);
      if (pass === MAX_PASSES || names.includes(null)) {
        return damaged('Rebuilding its indexes did not mend all of it.', backup);
      }
      try {
        for (const name of new Set(names as string[])) {
          db.exec(`REINDEX "${name.replace(/"/g, '""')}"`);
          rebuilt.add(name);
        }
      } catch (err) {
        return damaged(`Rebuilding an index failed: ${(err as Error).message}.`, backup);
      }
      problems = findProblems(db);
    }

    const indexes = [...rebuilt];
    console.log(`[db] Repaired the database: rebuilt ${indexes.join(', ')}. Copy from before: ${backup}`);
    return { state: 'repaired', checkedAt, problems: found, indexes, backup, detail: null, dismissed: false };
  }

  private set(health: DbHealth): void {
    this.health = health;
    try {
      const tmp = `${this.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(health, null, 2));
      renameSync(tmp, this.statePath);
    } catch (err) {
      console.warn(`[db] Could not save the database check: ${(err as Error).message}`);
    }
    this.emit('changed', health);
  }

  private load(): DbHealth {
    try {
      const kept = JSON.parse(readFileSync(this.statePath, 'utf-8')) as Partial<DbHealth>;
      if (!['ok', 'repaired', 'damaged'].includes(kept.state as string) || typeof kept.checkedAt !== 'number') return UNCHECKED;
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
      return {
        state: kept.state as DbHealth['state'],
        checkedAt: kept.checkedAt,
        problems: strings(kept.problems),
        indexes: strings(kept.indexes),
        backup: typeof kept.backup === 'string' ? kept.backup : null,
        detail: typeof kept.detail === 'string' ? kept.detail : null,
        dismissed: kept.dismissed === true,
      };
    } catch {
      return UNCHECKED;
    }
  }
}

/**
 * Copy the database into `backups/` beside it, keeping the newest `KEEP_BACKUPS` of the copies made
 * here (never a file of another name). The byte copy keeps the damage as evidence, which `VACUUM
 * INTO` would not. It is consistent because the caller holds the only connection that writes and is
 * outside a transaction. That is also why it is safe at all: closing any handle on the file drops
 * this process's POSIX locks on it, so this must never run inside a transaction.
 */
export function backupDatabase(dbPath: string, now: number): string {
  const dir = join(dirname(dbPath), 'backups');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const { size } = statSync(dbPath);
  const fs = statfsSync(dir);
  if (fs.bavail * fs.bsize < size * 1.5) throw new Error('not enough free disk space');

  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const dest = join(dir, `layman-${stamp}-before-repair.db`);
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
  for (const f of old) rmSync(join(dir, f), { force: true });
  return dest;
}
