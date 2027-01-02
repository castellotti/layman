import { describe, it, expect, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import type { Database } from '../db/database.js';
import { applyMigrations } from '../db/database.js';
import { SyncState } from './state.js';
import { SyncApplier } from './applier.js';
import { SyncJournal } from './journal.js';
import { SyncPusher, PusherError, type PushClient } from './pusher.js';
import { LaymanConfigSchema, type LaymanConfig } from '../config/schema.js';
import type { HelloResponse, PushBatch, PushResponse } from './protocol.js';

const REMOTE = 'remote-host';
const CENTRAL = 'central-host';

function remoteDb(): Database {
  const db = new BetterSqlite3(':memory:');
  applyMigrations(db);
  new SyncState(db).set('hostId', REMOTE);
  return db;
}

function centralDb(): Database {
  const db = new BetterSqlite3(':memory:');
  applyMigrations(db);
  new SyncState(db).set('hostId', CENTRAL);
  db.prepare("INSERT INTO sync_hosts (host_id, name, kind, first_seen, last_seen) VALUES (?, 'remote', 'remote', 1, 1)").run(REMOTE);
  return db;
}

function seed(db: Database, sessions: number, eventsPer: number): void {
  const s = db.prepare("INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen) VALUES (?, '', 'claude-code', 1, 2)");
  const e = db.prepare("INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES (?, ?, 'user_prompt', 1, 'claude-code', '{\"prompt\":\"hi\"}')");
  for (let i = 0; i < sessions; i++) {
    const sid = `s${i}`;
    s.run(sid);
    for (let j = 0; j < eventsPer; j++) e.run(`e${i}_${j}`, sid);
  }
}

function config(overrides: Partial<LaymanConfig['sync']> = {}): LaymanConfig {
  return LaymanConfigSchema.parse({ sync: { role: 'remote', hostId: REMOTE, hostName: 'box', centralUrl: 'http://c', token: 't', ...overrides } });
}

/** A fake client that applies batches into a real central database. */
class FakeCentral implements PushClient {
  applier: SyncApplier;
  journal = () => this.central.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM sync_log').get() as { s: number };
  helloCalls = 0;
  pushCalls = 0;
  /** Undefined: a central that predates it. */
  journalId: string | undefined;
  lastAckedSeq: number | null = null;
  constructor(public central: Database) {
    this.applier = new SyncApplier(central);
  }
  async hello(): Promise<HelloResponse> {
    this.helloCalls++;
    return { centralHostId: CENTRAL, centralHostName: 'central', protocolVersion: 1, lastAckedSeq: this.lastAckedSeq, headSeq: this.journal().s, journalId: this.journalId };
  }
  async push(batch: PushBatch): Promise<PushResponse> {
    this.pushCalls++;
    const { applied, conflicts } = this.applier.apply(batch.hostId, batch.entries);
    this.lastAckedSeq = batch.upToSeq ?? this.lastAckedSeq;
    return { ackSeq: batch.upToSeq ?? null, applied, conflicts, headSeq: this.journal().s, journalId: this.journalId };
  }
}

describe('SyncPusher', () => {
  let rdb: Database;
  let cdb: Database;
  let cfg: LaymanConfig;
  beforeEach(() => {
    rdb = remoteDb();
    cdb = centralDb();
    cfg = config();
  });

  it('backfills every kind then marks itself up to date', async () => {
    seed(rdb, 3, 2); // 3 sessions, 6 events
    const central = new FakeCentral(cdb);
    const pusher = new SyncPusher(rdb, central, () => cfg);

    const pushed = await pusher.drain();
    expect(pushed).toBe(3 + 6);
    expect(cdb.prepare('SELECT COUNT(*) AS n FROM recorded_sessions').get()).toEqual({ n: 3 });
    expect(cdb.prepare('SELECT COUNT(*) AS n FROM recorded_events').get()).toEqual({ n: 6 });

    // Cursor cleared; push_acked_seq set → no longer in backfill.
    const state = new SyncState(rdb);
    expect(state.get('push_backfill_cursor')).toBeNull();
    expect(state.get('push_acked_seq')).not.toBeNull();
    expect(pusher.status().backlog).toBe(0);
  });

  // `glove.showIpAddresses` is host-local: a gloved session's kept IPs never leave this host,
  // on backfill or incrementally. Central (FakeCentral applies without re-redaction) sees none.
  it('redacts kept IP addresses from pushed events when the PII filter is on', async () => {
    const ipEvent = (id: string) => rdb.prepare(
      "INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES (?, 's0', 'user_prompt', 1, 'pi', '{\"prompt\":\"fetch http://169.254.169.254/\"}')",
    ).run(id);
    seed(rdb, 1, 0);
    ipEvent('ip-backfill');
    cfg = LaymanConfigSchema.parse({ ...cfg, piiFilter: true });
    const pusher = new SyncPusher(rdb, new FakeCentral(cdb), () => cfg);
    await pusher.drain();
    ipEvent('ip-incremental');
    await pusher.drain();

    const rows = cdb.prepare('SELECT data_json FROM recorded_events ORDER BY id').all() as Array<{ data_json: string }>;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.data_json).not.toContain('169.254.169.254');
    // The remote keeps its own copy as recorded.
    expect((rdb.prepare("SELECT data_json FROM recorded_events WHERE id = 'ip-backfill'").get() as { data_json: string }).data_json)
      .toContain('169.254.169.254');
  });

  it('pushes events as recorded when the PII filter is off', async () => {
    seed(rdb, 1, 0);
    rdb.prepare("INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES ('ip', 's0', 'user_prompt', 1, 'pi', '{\"prompt\":\"fetch http://169.254.169.254/\"}')").run();
    cfg = LaymanConfigSchema.parse({ ...cfg, piiFilter: false });
    await new SyncPusher(rdb, new FakeCentral(cdb), () => cfg).drain();
    expect((cdb.prepare('SELECT data_json FROM recorded_events').get() as { data_json: string }).data_json).toContain('169.254.169.254');
  });

  it('replays new journal entries incrementally after backfill', async () => {
    seed(rdb, 1, 1);
    const central = new FakeCentral(cdb);
    const pusher = new SyncPusher(rdb, central, () => cfg);
    await pusher.drain();

    // New activity after backfill.
    rdb.prepare("INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen) VALUES ('s-new', '', 'pi', 5, 6)").run();
    rdb.prepare("INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES ('e-new', 's-new', 'user_prompt', 5, 'pi', '{}')").run();

    const pushed = await pusher.drain();
    expect(pushed).toBeGreaterThanOrEqual(2);
    expect(cdb.prepare("SELECT COUNT(*) AS n FROM recorded_sessions").get()).toEqual({ n: 2 });
    expect(pusher.status().backlog).toBe(0);
  });

  it('resumes an interrupted backfill from the persisted cursor', async () => {
    seed(rdb, 2, 1);
    const failing: PushClient = {
      async hello() { return { centralHostId: CENTRAL, centralHostName: 'c', protocolVersion: 1, lastAckedSeq: null, headSeq: 0 }; },
      async push() { throw new PusherError('network', 'boom'); },
    };
    const pusher1 = new SyncPusher(rdb, failing, () => cfg);
    await expect(pusher1.drain()).rejects.toBeInstanceOf(PusherError);

    // A cursor was persisted; nothing reached central.
    expect(new SyncState(rdb).get('push_backfill_cursor')).not.toBeNull();

    // Resume with a working client → completes without re-sending duplicates.
    const central = new FakeCentral(cdb);
    const pusher2 = new SyncPusher(rdb, central, () => cfg);
    await pusher2.drain();
    expect(cdb.prepare('SELECT COUNT(*) AS n FROM recorded_sessions').get()).toEqual({ n: 2 });
    expect(cdb.prepare("SELECT id, COUNT(*) AS n FROM recorded_events GROUP BY id HAVING n > 1").all()).toEqual([]);
  });

  it('leaves the acked cursor untouched when an incremental push fails', async () => {
    seed(rdb, 1, 1);
    const central = new FakeCentral(cdb);
    const pusher = new SyncPusher(rdb, central, () => cfg);
    await pusher.drain();
    const ackedAfterBackfill = new SyncState(rdb).get('push_acked_seq');

    // New entry, but pushing now fails.
    rdb.prepare("INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen) VALUES ('s2','', 'pi', 7, 8)").run();
    const failing: PushClient = {
      async hello() { return { centralHostId: CENTRAL, centralHostName: 'c', protocolVersion: 1, lastAckedSeq: null, headSeq: 0 }; },
      async push() { throw new PusherError('network', 'down'); },
    };
    const pusher2 = new SyncPusher(rdb, failing, () => cfg);
    await expect(pusher2.drain()).rejects.toBeInstanceOf(PusherError);
    // Cursor unchanged → the same entries re-send next time.
    expect(new SyncState(rdb).get('push_acked_seq')).toBe(ackedAfterBackfill);
  });

  it('reports a fatal state and pauses on a 401 (revoked)', async () => {
    seed(rdb, 1, 0);
    const revoked: PushClient = {
      async hello() { throw new PusherError('revoked', '401'); },
      async push() { throw new PusherError('revoked', '401'); },
    };
    const pusher = new SyncPusher(rdb, revoked, () => cfg);
    pusher.start();
    await new Promise((r) => setTimeout(r, 20));
    const status = pusher.status();
    expect(status.state).toBe('paused');
    expect(status.lastError).toContain('401');
    pusher.stop();
  });

  it('dedupes repeated journal entries for the same entity into one push', async () => {
    seed(rdb, 1, 0);
    const central = new FakeCentral(cdb);
    const pusher = new SyncPusher(rdb, central, () => cfg);
    await pusher.drain();

    // Touch the same session many times → many journal rows, one entity.
    const touch = rdb.prepare("UPDATE recorded_sessions SET last_seen = ? WHERE session_id = 's0'");
    for (let i = 0; i < 10; i++) touch.run(100 + i);

    central.pushCalls = 0;
    await pusher.drain();
    // One incremental push carrying a single deduped session upsert.
    expect(central.pushCalls).toBe(1);
    expect(pusher.status().backlog).toBe(0);
  });
});

describe('SyncPusher when central gets another database', () => {
  let rdb: Database;
  let log: string[];
  let central: FakeCentral;
  let pusher: SyncPusher;
  const sessions = (db: Database) => db.prepare('SELECT session_id FROM recorded_sessions ORDER BY 1').pluck().all();
  const addSession = (id: string) => rdb.prepare("INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen) VALUES (?, '', 'pi', 1, 2)").run(id);
  const state = () => new SyncState(rdb);

  beforeEach(async () => {
    rdb = remoteDb();
    log = [];
    central = new FakeCentral(centralDb());
    central.journalId = 'A';
    pusher = new SyncPusher(rdb, central, () => config(), { log: (m) => log.push(m) });
    seed(rdb, 2, 1);
    await pusher.drain();
    addSession('later');
    await pusher.drain();
  });

  /** Another file in central's place, with or without an id of its own. */
  const replace = (id: string | undefined, lastAckedSeq: number | null) => {
    const next = new FakeCentral(centralDb());
    Object.assign(central, { central: next.central, applier: next.applier, journalId: id, lastAckedSeq });
  };

  it('sends nothing again while it stays the same', async () => {
    expect(await pusher.drain()).toBe(0);
    expect(log).toEqual([]);
    expect(pusher.status().restartedAt).toBeNull();
  });

  it('sends everything again to one with another journal', async () => {
    // Even one whose position looks right.
    replace('B', central.lastAckedSeq);
    await pusher.drain();
    expect(sessions(central.central)).toEqual(['later', 's0', 's1']);
    expect(log).toHaveLength(1);
    expect(pusher.status().restartedAt).toBeGreaterThan(0);
    expect(await pusher.drain()).toBe(0);
  });

  it('sends everything again when central confirms less than it did, though it names the same journal', async () => {
    replace('A', central.lastAckedSeq! - 1);
    await pusher.drain();
    expect(sessions(central.central)).toEqual(['later', 's0', 's1']);
    expect(await pusher.drain(), 'once').toBe(0);
  });

  it('does not take a new token, which has confirmed nothing yet, for a loss', async () => {
    central.lastAckedSeq = null;
    expect(await pusher.drain()).toBe(0);
  });

  it('starts over when the database is replaced in the middle of a pass', async () => {
    addSession('newest');
    const hello = central.hello.bind(central);
    central.hello = async () => {
      const answer = await hello();
      replace('B', null);
      return answer;
    };
    await pusher.drain();
    expect(state().get('push_acked_seq'), 'the cursor is not about that journal').toBeNull();
    central.hello = hello;
    await pusher.drain();
    expect(sessions(central.central)).toEqual(['later', 'newest', 's0', 's1']);
  });

  it('remembers what was deleted, and deletes it again', async () => {
    rdb.prepare("DELETE FROM recorded_sessions WHERE session_id = 's0'").run();
    rdb.prepare("DELETE FROM recorded_sessions WHERE session_id = 's1'").run();
    await pusher.drain();
    new SyncJournal(rdb).compact({ localHostId: REMOTE, pushAckedSeq: state().getNum('push_acked_seq') });
    addSession('s1');
    await pusher.drain();
    replace('B', null);
    // As in the backup, where neither was deleted yet.
    for (const id of ['s0', 's1']) central.central.prepare("INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen, host_id) VALUES (?, '', 'pi', 1, 2, ?)").run(id, REMOTE);
    await pusher.drain();
    expect(sessions(central.central), 's1 was recorded again since').toEqual(['later', 's1']);
  });

  it('adopts the journal at the first contact, and starts over only if central is behind', async () => {
    const first = async (lastAckedSeq: number | null) => {
      state().delete('push_journal');
      state().delete('push_confirmed_seq');
      central.lastAckedSeq = lastAckedSeq;
      return pusher.drain();
    };
    const acked = state().getNum('push_acked_seq')!;
    expect(await first(acked)).toBe(0);
    expect(await first(acked - 1)).toBeGreaterThan(0);
    expect(state().get('push_journal')).toBe('A');
  });

  it('sends everything at the first contact when central confirms nothing, as a new one does', async () => {
    state().delete('push_journal');
    replace('B', null);
    await pusher.drain();
    expect(sessions(central.central)).toEqual(['later', 's0', 's1']);
    expect(await pusher.drain(), 'once').toBe(0);
  });

  it('does not delete what is here after all, when the journal lacks the line that says so', async () => {
    rdb.prepare("DELETE FROM recorded_sessions WHERE session_id = 's0'").run();
    addSession('s0');
    rdb.prepare("DELETE FROM sync_log WHERE entity_id = 's0' AND op = 'upsert'").run();
    replace('B', null);
    await pusher.drain();
    expect(sessions(central.central)).toEqual(['later', 's0', 's1']);
  });

  it('changes nothing with a central that names no journal', async () => {
    central.journalId = undefined;
    central.lastAckedSeq = 0;
    expect(await pusher.drain()).toBe(0);
    expect(state().get('push_journal')).toBe('A');
  });
});
