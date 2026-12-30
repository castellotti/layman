import BetterSqlite3 from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKUP_INTERVAL_MS, DatabaseBackups, checkFile, deleteBackup, listBackups, prepareRestore } from './backups.js';
import { applyMigrations, type Database } from './database.js';
import { backupStamp, type DbHealth } from './health.js';
import { startEmpty } from './swap.js';

let dir: string;
let dbPath: string;
let db: Database;
let now: number;
let state: DbHealth['state'];
let on: boolean;
const report = vi.fn((err: unknown) => (err as { code?: string }).code === 'SQLITE_CORRUPT');
let backups: DatabaseBackups;
const DAY = 24 * 60 * 60 * 1000;

const addEvent = (id: string) => db.prepare(
  "INSERT INTO recorded_events(id, session_id, type, timestamp, data_json) VALUES (?, 's', 'user_prompt', 1, ?)").run(id, 'x'.repeat(3000));
const make = () => new DatabaseBackups({ db, dbPath, health: { get: () => ({ state }) as DbHealth, report }, scheduled: () => on, now: () => now });
const files = () => readdirSync(join(dir, 'backups')).sort();
const kinds = () => listBackups(dbPath).map((f) => f.kind);
const put = (kind: string, at: number, bytes = 'x') => {
  mkdirSync(join(dir, 'backups'), { recursive: true });
  const name = `layman-${backupStamp(at)}-${kind}.db`;
  writeFileSync(join(dir, 'backups', name), bytes);
  return name;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'layman-backups-'));
  dbPath = join(dir, 'layman.db');
  db = new BetterSqlite3(dbPath);
  applyMigrations(db);
  db.prepare("INSERT INTO sync_state(key, value) VALUES ('hostId', 'h')").run();
  db.transaction(() => { for (let i = 0; i < 600; i++) addEvent(`e${i}`); })();
  now = Date.UTC(2026, 0, 10);
  state = 'ok';
  on = true;
  report.mockClear();
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  backups = make();
});
afterEach(async () => {
  await backups.stop();
  if (db.open) db.close();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Wrecks a table page in a file: something integrity_check finds and REINDEX cannot mend. */
function wreck(path: string): void {
  const d = new BetterSqlite3(path);
  const { rootpage } = d.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'recorded_events'").get() as { rootpage: number };
  const size = d.pragma('page_size', { simple: true }) as number;
  d.close();
  const bytes = readFileSync(path);
  bytes.fill(0xff, (rootpage - 1) * size, rootpage * size);
  writeFileSync(path, bytes);
}

describe('making a backup', () => {
  it('copies while events are recorded, and holds them', async () => {
    const job = backups.make('manual');
    expect(backups.state().running).toBe(true);
    expect(() => backups.make('manual')).toThrow(/already/);
    let turns = 0;
    const timer = setInterval(() => addEvent(`during${turns++}`), 1);
    await new Promise((r) => setTimeout(r, 0));
    addEvent('meanwhile');
    const file = await job;
    clearInterval(timer);
    expect(file).toMatchObject({ kind: 'manual', at: now, restorable: true, undo: false });
    expect(file.counts!.events).toBeGreaterThan(600);
    expect(backups.state()).toEqual({ running: false, error: null });
    const copy = new BetterSqlite3(join(dir, 'backups', file.name), { readonly: true });
    expect(copy.prepare("SELECT id FROM recorded_events WHERE id = 'meanwhile'").get()).toBeTruthy();
    copy.close();
    expect(statSync(join(dir, 'backups', file.name)).mode & 0o777).toBe(0o600);
    expect(files()).toEqual([file.name]);
  });

  it('never lets a damaged copy take a place, and has the database checked', async () => {
    const good = [put('scheduled', now - 20 * DAY), put('scheduled', now - 10 * DAY)];
    db.close();
    wreck(dbPath);
    db = new BetterSqlite3(dbPath);
    backups = make();
    await backups.runDue();
    expect(files()).toEqual(good);
    expect(backups.state().error).toMatch(/damaged/);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'SQLITE_CORRUPT' }), expect.any(String));
  });

  it('makes none of a database known to be damaged', async () => {
    state = 'damaged';
    expect(() => backups.make('manual')).toThrow(/damaged/);
    await backups.runDue();
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  it('ends at once when Layman stops, and leaves nothing behind', async () => {
    const job = backups.make('manual');
    const failed = expect(job).rejects.toThrow(/stopped/);
    await backups.stop();
    await failed;
    db.close();
    expect(files()).toEqual([]);
    expect(backups.state().error, 'not a failure').toBeNull();
  });

  it('clears away what a crash left, but not a restore in progress', async () => {
    const restoring = put('restoring', now);
    writeFileSync(join(dir, 'backups', `layman-${backupStamp(now)}-scheduled.db.tmp`), 'x');
    writeFileSync(join(dir, 'backups', `layman-${backupStamp(now)}-scheduled.db.tmp-journal`), 'x');
    const { name } = await backups.make('manual');
    expect(files()).toEqual([name, restoring].sort());
    expect(listBackups(dbPath)).toHaveLength(1);
  });
});

describe('the schedule', () => {
  it('makes one a week and keeps two, whatever else is there', async () => {
    const others = [put('manual', now - 300 * DAY), put('before-repair', now - 300 * DAY), put('damaged', now - 300 * DAY)];
    writeFileSync(join(dir, 'backups', 'layman-mine.db'), 'x');
    for (let week = 0; week < 4; week++) {
      await backups.runDue();
      await backups.runDue();
      now += BACKUP_INTERVAL_MS - 1;
      await backups.runDue();
      expect(kinds().filter((k) => k === 'scheduled')).toHaveLength(Math.min(week + 1, 2));
      now += 1;
    }
    expect(files()).toEqual(expect.arrayContaining([...others, 'layman-mine.db']));
  });

  it('makes none when switched off', async () => {
    on = false;
    await backups.runDue();
    expect(listBackups(dbPath)).toEqual([]);
  });

  it('waits after a failure before writing the whole database again', async () => {
    const spy = vi.spyOn(db, 'backup').mockRejectedValue(new Error('disk full'));
    await backups.runDue();
    await backups.runDue();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(backups.state().error).toBe('disk full');
    now += DAY;
    spy.mockRestore();
    await backups.runDue();
    expect(backups.state().error).toBeNull();
    expect(kinds()).toEqual(['scheduled']);
  });

  it('keeps the backups from before the database was replaced, which hold the only history', async () => {
    const old = [put('scheduled', now - 9 * DAY), put('scheduled', now - 2 * DAY)];
    await backups.stop();
    db.close();
    startEmpty(dbPath, now - DAY);
    db = new BetterSqlite3(dbPath);
    applyMigrations(db);
    backups = make();
    for (let week = 0; week < 4; week++) {
      await backups.runDue();
      now += BACKUP_INTERVAL_MS;
    }
    expect(files()).toEqual(expect.arrayContaining(old));
    expect(kinds().filter((k) => k === 'scheduled'), 'two of the old, two of the new').toHaveLength(4);
  });

  it('keeps the backups from before records went missing', async () => {
    const old = put('scheduled', now - 9 * DAY);
    // Also once the user deleted the copy that says so.
    deleteBackup(dbPath, put('records-missing', now - DAY));
    for (let week = 0; week < 4; week++) {
      await backups.runDue();
      now += BACKUP_INTERVAL_MS;
    }
    expect(files()).toContain(old);
  });
});

describe('a clock that was ahead', () => {
  it('does not make a backup every hour, nor delete the good ones', async () => {
    const future = [put('scheduled', now + 60 * DAY), put('scheduled', now + 50 * DAY)];
    for (let hour = 0; hour < 5; hour++) { await backups.runDue(); now += DAY / 24; }
    expect(files().filter((f) => !future.includes(f))).toHaveLength(1);
    expect(files()).toEqual(expect.arrayContaining(future));
  });

  it('does not make one every hour after a swap dated in the future', async () => {
    await backups.stop();
    db.close();
    startEmpty(dbPath, now + 30 * DAY);
    db = new BetterSqlite3(dbPath);
    applyMigrations(db);
    backups = make();
    for (let hour = 0; hour < 5; hour++) { await backups.runDue(); now += DAY / 24; }
    expect(kinds().filter((k) => k === 'scheduled')).toHaveLength(1);
  });
});

describe('listBackups and deleteBackup', () => {
  it('says what each is, and offers only what may be sound', () => {
    put('damaged', now - 3);
    const undone = put('before-undo-2', now - 2000);
    const cut = put('before-restore', now - 4000);
    writeFileSync(join(dir, 'backups', `${cut}-journal`), 'jj');
    writeFileSync(join(dir, 'backups', 'layman-20261228-before-reindex.db'), 'x');
    utimesSync(join(dir, 'backups', 'layman-20261228-before-reindex.db'), 5, 5);
    writeFileSync(join(dir, 'backups', 'notes.txt'), 'x');
    expect(listBackups(dbPath).map(({ kind, restorable, bytes }) => [kind, restorable, bytes])).toEqual([
      ['damaged', false, 1], ['before-undo', true, 1], ['before-restore', false, 3], ['other', false, 1],
    ]);
    deleteBackup(dbPath, cut);
    expect(files().some((f) => f.startsWith(cut)), 'with its journal').toBe(false);
    for (const bad of ['notes.txt', '../layman.db', 'layman-none.db']) expect(() => deleteBackup(dbPath, bad)).toThrow();
    expect(files()).toEqual(expect.arrayContaining(['notes.txt', undone]));
    expect(existsSync(dbPath)).toBe(true);
  });

  it('deletes all, and the one being made', async () => {
    for (const left of ['restoring.db', 'scheduled.db.tmp', 'before-repair.db.tmp']) {
      mkdirSync(join(dir, 'backups'), { recursive: true });
      writeFileSync(join(dir, 'backups', `layman-${backupStamp(now)}-${left}`), 'a whole database');
    }
    put('damaged', now);
    put('scheduled', now);
    const job = expect(backups.make('manual')).rejects.toThrow();
    expect(await backups.deleteAll()).toBe(2);
    await job;
    expect(files()).toEqual([]);
    await backups.make('manual');
    expect(kinds()).toEqual(['manual']);
  });
});

describe('prepareRestore', () => {
  it('makes a checked copy and leaves the backup', async () => {
    const { name } = await backups.make('manual');
    const copy = await prepareRestore(dbPath, name, { now });
    expect(files()).toEqual([name, copy].sort());
    expect(await checkFile(join(dir, 'backups', copy))).toMatchObject({ problems: [], counts: { events: 600 } });
  });

  it('ends a check at once when asked to stop', async () => {
    const { name } = await backups.make('manual');
    const stop = new AbortController();
    const job = prepareRestore(dbPath, name, { signal: stop.signal });
    setTimeout(() => stop.abort(), 5);
    await expect(job).rejects.toThrow('stopped');
    expect(files()).toEqual([name]);
  });

  it('refuses a backup that went bad since, or is none', async () => {
    const name = put('manual', now);
    copyFileSync(dbPath, join(dir, 'backups', name));
    wreck(join(dir, 'backups', name));
    await expect(prepareRestore(dbPath, name)).rejects.toThrow(/damaged/);
    await expect(prepareRestore(dbPath, put('damaged', now))).rejects.toThrow(/no such/);
    expect(files().filter((f) => f.includes('restoring'))).toEqual([]);
  });
});
