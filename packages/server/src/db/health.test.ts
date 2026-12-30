import BetterSqlite3 from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations, type Database } from './database.js';
import { CHECK_INTERVAL_MS, DatabaseHealth, backupDatabase, findProblems, isCorruption, repairableIndex, type DbHealth } from './health.js';
import { SyncJournal } from '../sync/journal.js';

let dir: string;
let dbPath: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'layman-health-'));
  dbPath = join(dir, 'layman.db');
  db = open();
  applyMigrations(db);
  const add = db.prepare("INSERT INTO sync_log(kind, entity_id, origin_host_id, op, created_at) VALUES ('event', ?, 'h', 'upsert', 1)");
  for (let i = 0; i < 300; i++) add.run(`e${i % 100}`);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const open = () => new BetterSqlite3(dbPath);

/** Real damage: rows written while SQLite does not know the index exists, so it misses them. */
function loseIndexEntries(index: string, write: string): void {
  db.unsafeMode(true);
  const row = db.prepare('SELECT rootpage, sql, tbl_name FROM sqlite_master WHERE name = ?').get(index) as { rootpage: number; sql: string; tbl_name: string };
  db.pragma('writable_schema = ON');
  db.prepare('DELETE FROM sqlite_master WHERE name = ?').run(index);
  db.pragma('writable_schema = OFF');
  db.close();
  db = open();
  db.unsafeMode(true);
  db.exec(write);
  db.pragma('writable_schema = ON');
  db.prepare("INSERT INTO sqlite_master(type, name, tbl_name, rootpage, sql) VALUES ('index', ?, ?, ?, ?)").run(index, row.tbl_name, row.rootpage, row.sql);
  db.pragma('writable_schema = OFF');
  db.close();
  db = open();
}
const damageJournalIndex = () => loseIndexEntries('idx_sync_log_entity', 
  // Two entries for one entity: compaction deletes the older, which the index does not hold.
  `INSERT INTO sync_log(kind, entity_id, origin_host_id, op, created_at)
   VALUES ('event', 'lost', 'h', 'upsert', 1), ('event', 'lost', 'h', 'upsert', 1)`);

const health = (over: Partial<ConstructorParameters<typeof DatabaseHealth>[0]> = {}) => new DatabaseHealth({ dbPath, ...over });
const tick = () => new Promise((r) => setImmediate(r));

describe('findings', () => {
  it('tells an index that can be rebuilt from anything else', () => {
    expect(repairableIndex('wrong # of entries in index idx_a')).toBe('idx_a');
    expect(repairableIndex('row 28999 missing from index idx_a')).toBe('idx_a');
    expect(repairableIndex('row 3 values differ from index idx_a')).toBe('idx_a');
    // Duplicates are in the table: REINDEX cannot choose between them.
    expect(repairableIndex('non-unique entry in index idx_a')).toBeNull();
    expect(repairableIndex('Tree 12 page 40: btreeInitPage() returns error code 11')).toBeNull();
    expect(repairableIndex('NULL value in recorded_events.type')).toBeNull();
  });

  it('knows corruption by its code only', () => {
    expect(isCorruption({ code: 'SQLITE_CORRUPT_INDEX' })).toBe(true);
    expect(isCorruption({ code: 'SQLITE_NOTADB' })).toBe(true);
    expect(isCorruption({ code: 'SQLITE_BUSY' })).toBe(false);
    expect(isCorruption(new Error('database disk image is malformed'))).toBe(false);
    expect(isCorruption(null)).toBe(false);
  });
});

describe('DatabaseHealth', () => {
  it('finds nothing wrong with a sound database, and makes no copy', () => {
    const h = health();
    h.attach(db);
    expect(h.get().state).toBe('ok');
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  it('rebuilds a damaged index, after which compaction works again', () => {
    damageJournalIndex();
    const journal = new SyncJournal(db);
    let thrown: unknown;
    try { journal.compact({ localHostId: 'h' }); } catch (err) { thrown = err; }
    expect(isCorruption(thrown), 'the crash this guards against').toBe(true);

    const h = health();
    h.attach(db);
    expect(h.get()).toMatchObject({ state: 'repaired', indexes: ['idx_sync_log_entity'], dismissed: false });
    expect(findProblems(db)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sync_log NOT INDEXED').get()).toEqual({ n: 302 });
    expect(journal.compact({ localHostId: 'h' })).toBe(201);

    // The copy is the file as it was, damage included, and only the user can read it.
    const copy = new BetterSqlite3(h.get().backup!, { readonly: true });
    expect(findProblems(copy)).not.toEqual([]);
    copy.close();
    expect(statSync(h.get().backup!).mode & 0o777).toBe(0o600);
  });

  it('changes nothing when a table is damaged', () => {
    const root = (db.prepare("SELECT rootpage AS r FROM sqlite_master WHERE name = 'sync_log'").get() as { r: number }).r;
    const size = db.pragma('page_size', { simple: true }) as number;
    db.close();
    const bytes = readFileSync(dbPath);
    bytes.fill(0xff, (root - 1) * size, root * size);
    writeFileSync(dbPath, bytes);
    db = open();

    const h = health();
    h.attach(db);
    expect(h.get()).toMatchObject({ state: 'damaged', backup: null, indexes: [] });
    expect(h.get().problems.length).toBeGreaterThan(0);
    expect(readFileSync(dbPath).equals(bytes)).toBe(true);
  });

  it('does not repair without a copy', () => {
    damageJournalIndex();
    const h = health({ backup: () => { throw new Error('not enough free disk space'); } });
    h.attach(db);
    expect(h.get().state).toBe('damaged');
    expect(h.get().detail).toContain('not enough free disk space');
    expect(findProblems(db)).not.toEqual([]);
    // Once there is room, asking again repairs it.
    const again = health();
    again.attach(db);
    expect(again.get().state).toBe('repaired');
  });

  it('checks at startup once a day, and always while damaged', () => {
    let now = 1_000_000;
    const first = health({ now: () => now });
    first.attach(db);
    damageJournalIndex();

    now += CHECK_INTERVAL_MS - 1;
    const sameDay = health({ now: () => now });
    sameDay.attach(db);
    expect(sameDay.get().state).toBe('ok');

    now += 1;
    const nextDay = health({ now: () => now });
    nextDay.attach(db);
    expect(nextDay.get().state).toBe('repaired');
  });

  it('keeps a repair on show until it is closed, across restarts', () => {
    damageJournalIndex();
    const h = health();
    h.attach(db);
    h.check();
    expect(h.get().state).toBe('repaired');
    const restarted = health();
    restarted.attach(db);
    expect(restarted.get()).toEqual(h.get());
    restarted.dismiss();
    expect(restarted.get()).toMatchObject({ state: 'repaired', dismissed: true });
    expect(restarted.check().state).toBe('ok');
  });

  it('repairs when a background task meets the damage, and never throws', async () => {
    const h = health();
    h.attach(db);
    damageJournalIndex();
    h.attach(db);
    const seen: DbHealth[] = [];
    h.on('changed', (s: DbHealth) => seen.push(s));
    const journal = new SyncJournal(db);
    const compact = () => h.guard('Sync log maintenance', () => { journal.compact({ localHostId: 'h' }); });
    expect(compact).not.toThrow();
    expect(compact).not.toThrow();
    await tick();
    expect(seen.map((s) => s.state)).toEqual(['repaired']);
    expect(journal.compact({ localHostId: 'h' })).toBe(201);

    expect(() => h.guard('Other', () => { throw new Error('unrelated'); })).not.toThrow();
    expect(h.report(new Error('unrelated'), 'x')).toBe(false);
  });

  it('answers a recurring error with one check per ten minutes', async () => {
    let now = 1_000_000;
    const h = health({ now: () => now });
    h.attach(db);
    const check = vi.spyOn(h, 'check');
    const err = { code: 'SQLITE_CORRUPT', message: 'malformed' };
    for (let i = 0; i < 5; i++) { expect(h.report(err, 'x')).toBe(true); await tick(); now += 1000; }
    expect(check).toHaveBeenCalledTimes(1);
    now += 10 * 60 * 1000;
    h.report(err, 'x');
    await tick();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('starts over from an unreadable state file', () => {
    writeFileSync(join(dir, 'db-health.json'), '{');
    const h = health();
    expect(h.get().state).toBe('unchecked');
    h.attach(db);
    expect(h.get().state).toBe('ok');
  });
});

describe('backupDatabase', () => {
  it('keeps the newest two of its own copies and no one else\'s', () => {
    for (let i = 0; i < 4; i++) backupDatabase(dbPath, Date.UTC(2026, 0, 1 + i));
    writeFileSync(join(dir, 'backups', 'layman-mine.db'), '');
    backupDatabase(dbPath, Date.UTC(2026, 0, 5));
    expect(readdirSync(join(dir, 'backups')).sort()).toEqual([
      'layman-20260104T000000Z-before-repair.db', 'layman-20260105T000000Z-before-repair.db', 'layman-mine.db',
    ]);
  });
});
