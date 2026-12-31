import BetterSqlite3 from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations, type Database } from './database.js';
import { CHECK_INTERVAL_MS, DatabaseHealth, backupDatabase, countMissingRows, findProblems, freeBytes, isCorruption, repairableIndex, requireCheck, type DbHealth } from './health.js';
import { SyncJournal } from '../sync/journal.js';
import { loadConfig, setConfig } from '../config/config.js';
import { startServerRepairing } from '../server.js';
import { SyncState } from '../sync/state.js';

// A test worker's homedir() ignores a stubbed HOME, and a started server's watchers would read the real one.
const home = vi.hoisted(() => ({ dir: '/nonexistent' }));
vi.mock('os', async (original) => ({ ...await original<typeof import('os')>(), homedir: () => home.dir }));

let dir: string;
let dbPath: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'layman-health-'));
  dbPath = join(dir, 'layman.db');
  db = open();
  applyMigrations(db);
  db.prepare("INSERT INTO sync_state(key, value) VALUES ('hostId', 'h')").run();
  const add = db.prepare("INSERT INTO sync_log(kind, entity_id, origin_host_id, op, created_at) VALUES ('event', ?, 'h', 'upsert', 1)");
  for (let i = 0; i < 300; i++) add.run(`e${i % 100}`);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
    expect(h.get()).toMatchObject({ state: 'repaired', indexes: ['idx_sync_log_entity'], missingRows: 0, dismissed: false });
    expect(findProblems(db)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sync_log NOT INDEXED').get()).toEqual({ n: 302 });
    expect(journal.compact({ localHostId: 'h' })).toBe(201);

    // The copy is the file as it was, damage included, and only the user can read it.
    const copy = new BetterSqlite3(h.get().backup!, { readonly: true });
    expect(findProblems(copy)).not.toEqual([]);
    copy.close();
    expect(statSync(h.get().backup!).mode & 0o777).toBe(0o600);
  });

  it('says when rows an index listed are gone from the table', () => {
    loseIndexEntries('idx_sync_log_entity', 'DELETE FROM sync_log WHERE seq IN (150, 151)');
    expect(countMissingRows(db)).toBe(2);
    const h = health();
    h.attach(db);
    expect(h.get()).toMatchObject({ state: 'repaired', missingRows: 2 });
    expect(h.get().backup).toMatch(/records-missing\.db$/);
  });

  it('keeps the first copy when a rebuild keeps failing', () => {
    // Duplicates under a unique index that does not hold them: the findings look repairable.
    db.exec("INSERT INTO recorded_qa(event_id, session_id, question, answer, created_at, sync_id) VALUES ('e','s','q','a',1,'same')");
    loseIndexEntries('idx_recorded_qa_sync_id', "INSERT INTO recorded_qa(event_id, session_id, question, answer, created_at, sync_id) VALUES ('e','s','q','a',1,'same')");
    let now = 1_000_000;
    let first: string | null = null;
    for (let i = 0; i < 4; i++) {
      const h = health({ now: () => (now += 60_000) });
      h.attach(db);
      expect(h.get().state).toBe('damaged');
      first ??= h.get().backup;
      expect(h.get().backup).toBe(first);
    }
    expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);
  });

  it('checks at the next start, whatever the last check\'s age, once start-up met damage', () => {
    health().attach(db);
    damageJournalIndex();
    requireCheck(dbPath);
    const h = health();
    h.attach(db);
    expect(h.get().state).toBe('repaired');
  });

  it('throws from a check that could not run, and keeps the last result', () => {
    const h = health();
    h.attach(db);
    const before = h.get();
    db.transaction(() => { expect(() => h.check()).toThrow('in use'); })();
    expect(h.get()).toBe(before);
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
    restarted.dismiss(restarted.get().checkedAt! - 1);
    expect(restarted.get().dismissed, 'another result was closed').toBe(false);
    restarted.dismiss(restarted.get().checkedAt!);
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

describe('startServerRepairing', () => {
  it.each([
    { met: 'where it cannot go on', crash: true },
    // The host statistics only count: the server runs, and the check comes right after.
    { met: 'while counting', crash: false },
  ])('repairs damage that start-up itself meets $met, though the last check is recent', async ({ crash }) => {
    vi.stubEnv('LAYMAN_DATA_DIR', dir);
    home.dir = dir;
    health().attach(db);
    db.exec(`INSERT INTO recorded_sessions(session_id, started_at, last_seen, host_id) VALUES ('s1', 1, 1, 'h'), ('s2', 1, 1, 'h');
      INSERT INTO recorded_events(id, session_id, type, timestamp, data_json) VALUES ('e1', 's1', 'user_prompt', 1, '{}')`);
    // The index still lists a row that is gone.
    loseIndexEntries('idx_recorded_sessions_host', "DELETE FROM recorded_sessions WHERE session_id = 's1'");
    expect(health().get().state).toBe('ok');
    db.close();

    const config = await loadConfig({ port: 18931, host: '127.0.0.1', open: false });
    config.sync.hostId = 'h';
    setConfig(config);
    if (crash) {
      vi.spyOn(SyncState.prototype, 'set').mockImplementationOnce(() => {
        throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT_INDEX' });
      });
    }
    const server = await startServerRepairing(config);
    try {
      await vi.waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${server.getPort()}/api/db/health`);
        expect(await res.json()).toMatchObject({ state: 'repaired', indexes: ['idx_recorded_sessions_host'], missingRows: 1 });
      });
    } finally {
      await server.stop();
      db = open();
    }
  });
});

describe('backupDatabase', () => {
  it('counts free space in fragments, which are not always blocks', () => {
    expect(freeBytes('/', () => ({ bavail: 1000, bsize: 1048576 }))).toBe(4096000);
    expect(freeBytes('/', () => ({ bavail: 1000, bsize: 1048576, frsize: 512 }))).toBe(512000);
  });

  it('never prunes the copy it is told to keep, nor evidence of lost records', () => {
    const first = backupDatabase(dbPath, Date.UTC(2026, 0, 1), { keep: null, evidence: false });
    const lost = backupDatabase(dbPath, Date.UTC(2026, 0, 2), { keep: first, evidence: true });
    for (let i = 3; i < 7; i++) backupDatabase(dbPath, Date.UTC(2026, 0, i), { keep: first, evidence: false });
    expect(existsSync(first)).toBe(true);
    expect(existsSync(lost)).toBe(true);
  });

  it('keeps the newest two of its own copies and no one else\'s', () => {
    const opts = { keep: null, evidence: false };
    for (let i = 0; i < 4; i++) backupDatabase(dbPath, Date.UTC(2026, 0, 1 + i), opts);
    writeFileSync(join(dir, 'backups', 'layman-mine.db'), '');
    writeFileSync(join(dir, 'backups', 'layman-20260101T000000Z-before-repair.db.tmp'), '');
    backupDatabase(dbPath, Date.UTC(2026, 0, 5), opts);
    expect(readdirSync(join(dir, 'backups')).sort()).toEqual([
      'layman-20260104T000000Z-before-repair.db', 'layman-20260105T000000Z-before-repair.db', 'layman-mine.db',
    ]);
  });
});
