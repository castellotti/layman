import BetterSqlite3 from 'better-sqlite3';
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations, type Database } from './database.js';
import { listBackups } from './backups.js';
import { DatabaseRebuild, addRecordedSince, copyClosed } from './rebuild.js';
import { rebuild } from './rebuild-process.js';

let dir: string;
let dbPath: string;
let out: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'layman-rebuild-'));
  dbPath = join(dir, 'layman.db');
  out = join(dir, 'out.db');
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  make(dbPath);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const SESSIONS = 40;
const EVENTS = 3000;
const LONG = 'long text '.repeat(2000);

const addEvent = (db: Database, i: number, session = `s${i % SESSIONS}`) => db.prepare(
  "INSERT INTO recorded_events (id, session_id, type, timestamp, data_json) VALUES (?, ?, 'user_prompt', ?, ?)",
).run(`e${i}`, session, 1000 + i, JSON.stringify({ prompt: i % 100 === 7 ? `${i} ${LONG}` : `prompt ${i} für €` }));

/** Something in every table, each with its optional columns both set and not. */
function make(path: string): void {
  const db = new BetterSqlite3(path);
  applyMigrations(db);
  db.prepare("INSERT INTO sync_state (key, value) VALUES ('hostId', 'here')").run();
  db.transaction(() => {
    for (let i = 0; i < SESSIONS; i++) {
      db.prepare('INSERT INTO recorded_sessions (session_id, cwd, started_at, last_seen, session_name, host_id) VALUES (?, ?, 1, ?, ?, ?)')
        .run(`s${i}`, `/work/${i}`, i, i % 2 ? `name ${i}` : null, i === 5 ? 'elsewhere' : null);
    }
    for (let i = 0; i < EVENTS; i++) addEvent(db, i);
    for (const t of ['bookmark_folders', 'highlight_folders']) {
      db.prepare(`INSERT INTO ${t} (id, name, sort_order, created_at) VALUES (?, ?, 0, 1)`).run(`${t}-1`, `my ${t}`);
    }
    for (const [i, folder] of [[1, 'bookmark_folders-1'], [2, null]] as const) {
      db.prepare("INSERT INTO bookmarks (id, folder_id, session_id, name, sort_order, created_at) VALUES (?, ?, 's1', 'b', 0, 1)").run(`b${i}`, folder);
      db.prepare("INSERT INTO highlights (id, folder_id, session_id, prompt_event_id, response_event_id, name, sort_order, created_at) VALUES (?, ?, 's1', 'e1', 'e2', 'h', 0, 1)")
        .run(`h${i}`, folder && 'highlight_folders-1');
      db.prepare("INSERT INTO recorded_qa (event_id, session_id, question, answer, model, created_at) VALUES ('e1', 's1', 'q', 'a', ?, 1)").run(folder);
      db.prepare('INSERT INTO knowledge_notes (id, text, created_at, updated_at, query_id) VALUES (?, ?, 1, 1, ?)').run(`n${i}`, 'note', folder);
      db.prepare("INSERT INTO knowledge_queries (id, asked_at, question, scope_json, status, trace_json, answer, thread_id) VALUES (?, 1, 'q', '{}', 'done', '{}', ?, 'k1')").run(`k${i}`, folder);
      db.prepare("INSERT INTO sync_peers (token_hash, name, host_id, created_at, revoked_at) VALUES (?, 'p', ?, 1, ?)").run(`t${i}`, folder, i === 1 ? 5 : null);
      db.prepare("INSERT INTO sync_hosts (host_id, name, kind, platform, first_seen, last_seen) VALUES (?, 'h', 'remote', ?, 1, 1)").run(`host${i}`, folder);
      db.prepare("INSERT INTO sync_suppressions (kind, entity_id, created_at) VALUES ('event', ?, 1)").run(`x${i}`);
      db.prepare('INSERT INTO net_sessions (token, env, session_name, first_seen, last_seen, watermark, carry_json) VALUES (?, ?, ?, 1, 1, 1, ?)').run(`g${i}`, 'g', 'g', folder && '[]');
      db.prepare('INSERT INTO net_destinations (token, host, group_key, last_ip, first_seen, last_seen) VALUES (?, ?, ?, ?, 1, 1)').run(`g${i}`, 'example.com', 'k', folder);
      db.prepare("INSERT INTO net_hours (token, hour, dest_key, first_t, last_t) VALUES (?, 1, 'k', 1, 1)").run(`g${i}`);
      db.prepare('INSERT INTO net_runs (token, run, started, ended) VALUES (?, ?, 1, ?)').run(`g${i}`, 'r', folder && 2);
    }
  })();
  db.close();
}

const TABLES = (() => {
  const db = new BetterSqlite3(':memory:');
  applyMigrations(db);
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[]).filter((t) => t !== 'schema_migrations');
})();

function using<T>(path: string, fn: (db: Database) => T): T {
  const db = new BetterSqlite3(path);
  try { return fn(db); } finally { db.close(); }
}
const contents = (path: string) => using(path, (db) => Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT rowid AS _r, * FROM ${t} ORDER BY rowid`).all()])));
const pagesOf = (table: string, type: string) => using(dbPath, (db) =>
  db.prepare('SELECT pageno FROM dbstat WHERE name = ? AND pagetype = ? ORDER BY path').pluck().all(table, type) as number[]);

function wreck(pages: number[], byte = 0, path = dbPath): void {
  const fd = openSync(path, 'r+');
  for (const p of pages) writeSync(fd, Buffer.alloc(4096, byte), 0, 4096, (p - 1) * 4096);
  closeSync(fd);
}
const run = (over: Partial<Parameters<typeof rebuild>[0]> = {}) => {
  rmSync(out, { force: true });
  return rebuild({ source: dbPath, out, backup: null, redact: false, ...over });
};
/** The database as it is now, as a backup made at this point. */
function backUp(): string {
  const path = join(dir, 'backup.db');
  cpSync(dbPath, path);
  return path;
}
const NOTHING = { rows: 0, atLeast: false };

describe('rebuild', () => {
  it('copies a sound database exactly, schema included, and journals nothing', () => {
    const before = contents(dbPath);
    const result = run();
    expect(contents(out)).toEqual(before);
    expect(result).toMatchObject({ counts: { sessions: SESSIONS, events: EVENTS }, lost: { sessions: NOTHING, events: NOTHING, other: NOTHING } });
    const schema = (p: string) => using(p, (db) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all());
    expect(schema(out)).toEqual(schema(dbPath));
  });

  it('finds every row below a lost inner page, and all of a table whose first page is lost', () => {
    const before = contents(dbPath);
    const [root] = pagesOf('recorded_events', 'internal');
    wreck([root], 0xab);
    expect(using(dbPath, (db) => { try { return db.prepare('SELECT COUNT(*) FROM recorded_events NOT INDEXED').get(); } catch (e) { return (e as { code: string }).code; } })).toBe('SQLITE_CORRUPT');
    expect(run().lost.events).toEqual(NOTHING);
    expect(contents(out)).toEqual(before);
  });

  it('finds every row of every table when the first page, and so the schema, is lost', () => {
    const before = contents(dbPath);
    wreck([1]);
    const result = run();
    expect(contents(out)).toEqual(before);
    expect(result.lost.events, 'nothing says what there was').toEqual({ rows: 0, atLeast: true });
  });

  it('counts what a lost leaf held, from the indexes', () => {
    wreck(pagesOf('recorded_events', 'leaf').slice(4, 6));
    const { lost, counts } = run();
    expect(lost.events.atLeast).toBe(false);
    expect(lost.events.rows).toBeGreaterThan(0);
    expect(counts.events + lost.events.rows).toBe(EVENTS);
  });

  it('gives up a row whose long text is damaged, which SQLite would hand out as if it were whole', () => {
    // The last page of a chain: its number of the next page, zero, is still right.
    wreck([pagesOf('recorded_events', 'overflow').at(-1)!]);
    expect(run().lost.events).toEqual({ rows: 1, atLeast: false });
  });

  it('fills gaps from a backup, and only gaps', () => {
    const backup = backUp();
    using(dbPath, (db) => {
      db.exec("DELETE FROM recorded_events WHERE session_id = 's3'; DELETE FROM recorded_sessions WHERE session_id = 's3'; DELETE FROM bookmarks WHERE id = 'b2'");
      addEvent(db, 9000);
    });
    const before = contents(dbPath);
    wreck([...pagesOf('recorded_events', 'leaf').slice(2, 5), ...pagesOf('recorded_sessions', 'leaf').slice(0, 1)]);
    const result = run({ backup });
    expect(contents(out)).toEqual(before);
    expect(result.fromBackup.events).toBeGreaterThan(0);
    expect(result.fromBackup.sessions).toBeGreaterThan(0);
  });

  it('does not bring back what was deleted when no index is left to say so', () => {
    const backup = backUp();
    using(dbPath, (db) => db.exec("DELETE FROM recorded_events WHERE session_id = 's3'; DELETE FROM recorded_sessions WHERE session_id = 's3'"));
    const before = contents(dbPath);
    const indexes = using(dbPath, (db) => db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'index' AND tbl_name = 'recorded_events'").pluck().all() as number[]);
    wreck([...indexes, ...pagesOf('recorded_events', 'leaf').slice(2, 5)]);
    run({ backup });
    expect(contents(out)).toEqual(before);
  });

  it('does not bring back deleted rows that still lie in free pages', () => {
    using(dbPath, (db) => {
      db.pragma('secure_delete = OFF');
      db.exec("DELETE FROM recorded_events WHERE rowid BETWEEN 500 AND 2500");
    });
    const before = contents(dbPath);
    for (const page of [pagesOf('recorded_events', 'internal')[0], 1]) {
      wreck([page]);
      run();
      expect(contents(out).recorded_events).toEqual(before.recorded_events);
    }
  });

  it('puts what comes from a backup through the PII filter when that is on', () => {
    using(dbPath, (db) => db.prepare("UPDATE recorded_events SET data_json = ? WHERE id = 'e1'").run(JSON.stringify({ prompt: 'write to jane@example.com' })));
    const backup = backUp();
    wreck(pagesOf('recorded_events', 'leaf').slice(0, 1));
    const e1 = () => using(out, (db) => db.prepare("SELECT data_json FROM recorded_events WHERE id = 'e1'").pluck().get());
    run({ backup });
    expect(e1()).toContain('jane@example.com');
    run({ backup, redact: true });
    expect(e1()).toBeDefined();
    expect(e1()).not.toContain('jane@example.com');
  });

  it('never takes sync tokens or journal lines from a backup', () => {
    const backup = backUp();
    using(dbPath, (db) => db.exec("UPDATE sync_peers SET revoked_at = 9"));
    wreck([...pagesOf('sync_peers', 'leaf'), ...pagesOf('sync_log', 'leaf').slice(0, 2)]);
    const lines = run({ backup }) && contents(out);
    expect(lines.sync_peers).toEqual([]);
    expect(lines.sync_log.length).toBeLessThan(contents(backup).sync_log.length);
  });

  it('gives events whose session is lost a session, of the machine they came from', () => {
    wreck(pagesOf('recorded_sessions', 'leaf'));
    const { counts, lost } = run();
    expect(counts.sessions).toBe(SESSIONS);
    expect(lost.sessions.rows).toBe(SESSIONS);
    expect(using(out, (db) => db.prepare("SELECT session_id, host_id FROM recorded_sessions WHERE session_id IN ('s4', 's5') ORDER BY 1").all()))
      .toEqual([{ session_id: 's4', host_id: 'here' }, { session_id: 's5', host_id: 'elsewhere' }]);
  });

  it('leaves events without a session as they are when no session was lost', () => {
    using(dbPath, (db) => addEvent(db, 9000, 'nobody'));
    expect(run().counts.sessions).toBe(SESSIONS);
  });

  it('keeps a table and a column that a newer Layman added', () => {
    using(dbPath, (db) => db.exec("ALTER TABLE bookmarks ADD COLUMN colour TEXT; UPDATE bookmarks SET colour = 'red'; CREATE TABLE later (id TEXT PRIMARY KEY, n INTEGER); INSERT INTO later VALUES ('a', 1)"));
    run();
    expect(using(out, (db) => [db.prepare("SELECT colour FROM bookmarks WHERE id = 'b1'").pluck().get(), db.prepare('SELECT * FROM later').all()])).toEqual(['red', [{ id: 'a', n: 1 }]]);
  });

  /** What a file cut short keeps: its free list names pages that are gone. */
  const cut = (pages: number) => truncateSync(dbPath, statSync(dbPath).size - pages * 4096);
  const dropSessions = (ids: string[]) => using(dbPath, (db) => {
    db.pragma('secure_delete = OFF');
    for (const id of ids) db.exec(`DELETE FROM recorded_events WHERE session_id = '${id}'; DELETE FROM recorded_sessions WHERE session_id = '${id}'`);
  });
  /** Sessions whose events fill pages of their own, which are free once they are deleted. */
  const addBlock = (id: string, from: number, n = 400) => using(dbPath, (db) => db.transaction(() => {
    db.prepare('INSERT INTO recorded_sessions (session_id, started_at, last_seen) VALUES (?, 1, 1)').run(id);
    for (let i = 0; i < n; i++) addEvent(db, from + i, id);
  })());
  const eventsOf = (id: string, path = out) => using(path, (db) => db.prepare('SELECT COUNT(*) FROM recorded_events WHERE session_id = ?').pluck().get(id));
  const freeTrunk = () => using(dbPath, () => readFileSync(dbPath).readUInt32BE(32));

  it('leaves deleted sessions deleted when the file is cut short', () => {
    addBlock('gone', 10_000);
    dropSessions(['gone']);
    addBlock('later', 20_000, 40);
    expect(freeTrunk()).toBeGreaterThan(0);
    cut(2);
    run();
    expect(eventsOf('gone')).toBe(0);
  });

  it('leaves deleted sessions deleted when the list of free pages is lost with the table\'s first page', () => {
    addBlock('gone', 10_000);
    addBlock('stays', 20_000);
    dropSessions(['gone']);
    const before = contents(dbPath);
    wreck([freeTrunk(), pagesOf('recorded_events', 'internal')[0]]);
    const result = run();
    expect(contents(out).recorded_events).toEqual(before.recorded_events);
    expect(result.counts.events).toBe(EVENTS + 400);
    // Without its schema no index can be asked: the journal alone says so.
    wreck([1]);
    run();
    expect(eventsOf('gone')).toBe(0);
    expect(eventsOf('stays')).toBe(400);
  });

  it('keeps a found row that a damaged index does not list', () => {
    const before = contents(dbPath);
    const [index] = using(dbPath, (db) => {
      const root = (name: string) => db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').pluck().get(name) as number;
      // The index on type, answered by another, empty index's page.
      return [[root('idx_recorded_events_type'), root('idx_knowledge_queries_thread')]];
    });
    using(dbPath, (db) => db.exec('DELETE FROM knowledge_queries'));
    before.knowledge_queries = [];
    const bytes = readFileSync(dbPath);
    bytes.copy(bytes, (index[0] - 1) * 4096, (index[1] - 1) * 4096, index[1] * 4096);
    writeFileSync(dbPath, bytes);
    wreck([pagesOf('recorded_events', 'leaf')[3]]);
    const [root] = pagesOf('recorded_events', 'internal');
    run();
    const expected = contents(out).recorded_events.length;
    expect(expected).toBeGreaterThan(EVENTS - 200);
    wreck([root]);
    run();
    expect(contents(out).recorded_events.length).toBe(expected);
  });

  it('does not take a page of another table for its own', () => {
    const before = contents(dbPath);
    const [events] = pagesOf('recorded_events', 'internal');
    const [journal] = pagesOf('sync_log', 'internal');
    const bytes = readFileSync(dbPath);
    bytes.copy(bytes, (events - 1) * 4096, (journal - 1) * 4096, journal * 4096);
    writeFileSync(dbPath, bytes);
    expect(run().lost.events).toEqual(NOTHING);
    expect(contents(out)).toEqual(before);
  });

  it('puts every text of a backup through the PII filter', () => {
    const mail = 'jane@example.com';
    using(dbPath, (db) => db.exec(`UPDATE knowledge_notes SET text = '${mail}'; UPDATE knowledge_queries SET question = '${mail}', answer = '${mail}', error = '${mail}';
      UPDATE recorded_sessions SET session_name = '${mail}'`));
    const backup = backUp();
    wreck([...pagesOf('knowledge_notes', 'leaf'), ...pagesOf('knowledge_queries', 'leaf'), ...pagesOf('recorded_sessions', 'leaf')]);
    run({ backup, redact: true });
    const { knowledge_notes, knowledge_queries, recorded_sessions } = contents(out);
    expect([knowledge_notes.length, knowledge_queries.length, recorded_sessions.length]).toEqual([2, 2, SESSIONS]);
    expect(JSON.stringify([knowledge_notes, knowledge_queries, recorded_sessions])).not.toContain(mail);
  });

  it('does not put a deleted row in the place of the one that took its number', () => {
    const backup = backUp();
    using(dbPath, (db) => db.exec("DELETE FROM knowledge_notes WHERE id = 'n2'; INSERT INTO knowledge_notes (id, text, created_at, updated_at) VALUES ('new', 'newer', 2, 2)"));
    wreck(pagesOf('knowledge_notes', 'leaf'));
    const { lost } = run({ backup });
    expect(contents(out).knowledge_notes.map((n) => (n as { id: string }).id)).toEqual(['n1']);
    expect(lost.other).toEqual({ rows: 1, atLeast: false });
  });

  it('passes over a row of the backup whose JSON is broken', () => {
    using(dbPath, (db) => db.exec("UPDATE recorded_events SET data_json = '{' WHERE id = 'e1'"));
    const backup = backUp();
    wreck(pagesOf('recorded_events', 'leaf').slice(0, 1));
    for (const redact of [true, false]) {
      expect(run({ backup, redact }).lost.events).toEqual({ rows: 1, atLeast: false });
      expect(using(out, (db) => db.prepare("SELECT id FROM recorded_events WHERE id IN ('e1', 'e2')").pluck().all())).toEqual(['e2']);
    }
  });

  it('fills a bookmark whose session was deleted, which deleting a session does not touch', () => {
    const backup = backUp();
    dropSessions(['s1']);
    wreck(pagesOf('bookmarks', 'leaf'));
    run({ backup });
    expect(contents(out).bookmarks).toHaveLength(2);
  });

  it('lists a session again that was deleted once and recorded since', () => {
    dropSessions(['s4']);
    using(dbPath, (db) => {
      db.prepare("INSERT INTO recorded_sessions (session_id, started_at, last_seen) VALUES ('s4', 1, 1)").run();
      addEvent(db, 9000, 's4');
    });
    wreck(pagesOf('recorded_sessions', 'leaf'));
    expect(run().counts.sessions).toBe(SESSIONS);
    expect(eventsOf('s4')).toBe(1);
  });

  it('keeps the journal\'s numbers going up', () => {
    using(dbPath, (db) => db.exec('DELETE FROM sync_log'));
    const { journalSeq } = run();
    expect(journalSeq).toBeGreaterThan(EVENTS);
    using(out, (db) => addEvent(db, 9000));
    expect(using(out, (db) => db.prepare('SELECT MAX(seq) FROM sync_log').pluck().get())).toBe(journalSeq + 1);
  });
});

describe('addRecordedSince', () => {
  it('brings over what was recorded, changed and deleted after the copy', () => {
    const { journalSeq } = run();
    using(dbPath, (db) => {
      addEvent(db, 9000);
      db.prepare("UPDATE recorded_events SET data_json = '{}' WHERE id = 'e7'").run();
      db.exec(`UPDATE recorded_sessions SET last_seen = 99 WHERE session_id = 's1';
        DELETE FROM recorded_events WHERE session_id = 's3'; DELETE FROM recorded_sessions WHERE session_id = 's3';
        DELETE FROM bookmarks WHERE id = 'b1'; INSERT INTO bookmark_folders VALUES ('new', 'n', 1, 1, 'here', 1);
        INSERT INTO recorded_qa (event_id, session_id, question, answer, created_at) VALUES ('e1', 's1', 'q2', 'a2', 1);
        DELETE FROM knowledge_notes WHERE id = 'n1'; UPDATE sync_peers SET revoked_at = 7 WHERE token_hash = 't2';
        UPDATE net_sessions SET flows = 12`);
    });
    expect(addRecordedSince(out, dbPath, journalSeq)).toEqual(NOTHING);
    expect(contents(out)).toEqual(contents(dbPath));
    const triggers = (p: string) => using(p, (db) => db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'").pluck().get());
    expect(triggers(out)).toBe(triggers(dbPath));
  });

  it('forgets the events of a session that was deleted and then went on', () => {
    const { journalSeq } = run();
    using(dbPath, (db) => {
      db.exec("DELETE FROM recorded_qa WHERE session_id = 's1'; DELETE FROM recorded_events WHERE session_id = 's1'; DELETE FROM recorded_sessions WHERE session_id = 's1'");
      db.prepare("INSERT INTO recorded_sessions (session_id, started_at, last_seen) VALUES ('s1', 1, 1)").run();
      addEvent(db, 9000, 's1');
    });
    expect(addRecordedSince(out, dbPath, journalSeq)).toEqual(NOTHING);
    expect(contents(out)).toEqual(contents(dbPath));
  });

  it('does not put a damaged row back over the one from the backup', () => {
    const backup = backUp();
    using(dbPath, (db) => db.exec("UPDATE knowledge_queries SET trace_json = '{' WHERE id = 'k1'; UPDATE recorded_events SET data_json = '{' WHERE id = 'e1'"));
    // As the rebuild leaves it when it took both from the backup.
    const { journalSeq } = rebuild({ source: backup, out, backup: null, redact: false });
    using(dbPath, (db) => addEvent(db, 9000));
    expect(addRecordedSince(out, dbPath, journalSeq)).toEqual({ rows: 1, atLeast: false });
    using(out, (db) => {
      expect(db.prepare("SELECT trace_json FROM knowledge_queries WHERE id = 'k1'").pluck().get()).toBe('{}');
      expect(db.prepare("SELECT data_json FROM recorded_events WHERE id = 'e1'").pluck().get()).toContain('prompt 1');
      expect(db.prepare("SELECT 1 FROM recorded_events WHERE id = 'e9000'").get()).toBeDefined();
    });
  });

  it('reads the journal from both ends, and says that there may be more', () => {
    const { journalSeq } = run();
    using(dbPath, (db) => db.transaction(() => { for (let i = 0; i < 1000; i++) addEvent(db, 10_000 + i); })());
    const leaves = pagesOf('sync_log', 'leaf');
    wreck([leaves.at(-5)!]);
    const lost = addRecordedSince(out, dbPath, journalSeq);
    expect(lost.atLeast).toBe(true);
    using(out, (db) => {
      const has = db.prepare('SELECT 1 FROM recorded_events WHERE id = ?');
      expect(has.get('e10000')).toBeDefined();
      expect(has.get('e10999')).toBeDefined();
    });
  });

  it('leaves out what cannot be read, and keeps what the rebuild has', () => {
    const { journalSeq } = run();
    using(dbPath, (db) => { addEvent(db, 9000); db.exec("UPDATE recorded_events SET risk_level = 'low' WHERE id = 'e200'"); });
    wreck(pagesOf('recorded_events', 'leaf').slice(1, 20));
    expect(addRecordedSince(out, dbPath, journalSeq)).toEqual({ rows: 1, atLeast: false });
    const events = using(out, (db) => db.prepare("SELECT id, risk_level FROM recorded_events WHERE id IN ('e200', 'e9000') ORDER BY id").all());
    expect(events).toEqual([{ id: 'e200', risk_level: null }, { id: 'e9000', risk_level: null }]);
  });
});

describe('DatabaseRebuild', () => {
  const until = async (job: DatabaseRebuild, state: string) => {
    await vi.waitFor(() => expect(job.status().state).toBe(state), { timeout: 20_000, interval: 20 });
  };
  const copy = (dest: string) => copyClosed(dbPath, dest);
  const kept = () => readdirSync(join(dir, 'backups'));

  it('runs in a process of its own, and leaves one file that no list shows', async () => {
    wreck(pagesOf('recorded_events', 'leaf').slice(4, 5));
    mkdirSync(join(dir, 'backups'));
    const job = new DatabaseRebuild(dbPath);
    job.start({ copy, redact: true });
    expect(job.active()).toBe(true);
    expect(() => job.start({ copy, redact: true })).toThrow('already');
    await until(job, 'ready');
    expect(job.status().result!.lost.events.rows).toBeGreaterThan(0);
    expect(kept()).toEqual([job.ready()!.name]);
    expect(listBackups(dbPath)).toEqual([]);
    await job.cancel();
    expect(kept()).toEqual([]);
    expect(job.status().state).toBe('idle');
  }, 30_000);

  it('can be ended at any point, and says why it failed', async () => {
    const job = new DatabaseRebuild(dbPath);
    job.start({ copy, redact: true });
    await job.cancel();
    expect(job.status()).toMatchObject({ state: 'idle', error: null });
    expect(kept()).toEqual([]);
    job.start({ copy: async () => { throw new Error('no such luck'); }, redact: true });
    await until(job, 'failed');
    expect(job.status().error).toBe('no such luck');
    expect(existsSync(dbPath)).toBe(true);
    expect(kept()).toEqual([]);
  }, 30_000);
});
