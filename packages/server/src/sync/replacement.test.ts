import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import BetterSqlite3 from 'better-sqlite3';
import { applyMigrations } from '../db/database.js';
import { prepareReplacement, readKept } from './replacement.js';
import { SyncState, type SyncStateKey } from './state.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'layman-replacement-'));
  file = join(dir, 'copy.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const open = (path = file) => {
  const db = new BetterSqlite3(path);
  applyMigrations(db);
  return db;
};
const stateOf = (values: Partial<Record<SyncStateKey, string>>) => {
  const db = open();
  for (const [k, v] of Object.entries(values)) new SyncState(db).set(k as SyncStateKey, v);
  db.close();
};
const state = () => {
  const db = open();
  const rows = Object.fromEntries(db.prepare('SELECT key, value FROM sync_state').raw().all() as Array<[string, string]>);
  db.close();
  return rows;
};

describe('prepareReplacement', () => {
  it('takes only the id of its journal from a backup', () => {
    stateOf({ hostId: 'h', journalId: 'A', push_acked_seq: '7', pull_acked_seq: '9' });
    prepareReplacement(file, { newJournal: true });
    expect(state()).toEqual({ hostId: 'h', push_acked_seq: '7', pull_acked_seq: '9' });
  });

  it('leaves the id for an undo', () => {
    stateOf({ journalId: 'A' });
    prepareReplacement(file, { newJournal: false });
    expect(state()).toEqual({ journalId: 'A' });
  });

  it('makes a rebuilt remote send and download everything, and read the deletions since its old position', () => {
    stateOf({ hostId: 'h', journalId: 'A', push_acked_seq: '7', push_confirmed_seq: '7', push_journal: 'C', pull_acked_seq: '9', pull_journal: 'C' });
    prepareReplacement(file, { newJournal: true, rebuilt: true });
    expect(state()).toEqual({ hostId: 'h', push_journal: 'C', pull_snapshot_head: '9', pull_journal: 'C' });
  });

  it('keeps deleted sessions of other machines deleted, except those the file brings back', () => {
    const used = open(join(dir, 'used.db'));
    const suppress = (db: typeof used, id: string) => db.prepare("INSERT INTO sync_suppressions VALUES ('session', ?, 1)").run(id);
    suppress(used, 'gone');
    suppress(used, 'in-backup');
    const kept = readKept(used);
    used.close();
    const copy = open();
    suppress(copy, 'its-own');
    copy.prepare("INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen, host_id) VALUES ('in-backup', '', 'pi', 1, 2, 'other')").run();
    copy.close();
    prepareReplacement(file, { kept, newJournal: true });
    const db = open();
    expect(db.prepare('SELECT entity_id FROM sync_suppressions ORDER BY 1').pluck().all()).toEqual(['gone', 'its-own']);
    db.close();
  });

  it('accepts a backup from before multi-host sync', () => {
    const db = new BetterSqlite3(file);
    db.exec('CREATE TABLE recorded_sessions (session_id TEXT)');
    db.close();
    expect(() => prepareReplacement(file, { kept: { peers: [], suppressions: [] }, newJournal: true })).not.toThrow();
  });
});
