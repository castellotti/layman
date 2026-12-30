import BetterSqlite3 from 'better-sqlite3';
import { ensureLaymanDataDir, laymanDbPath } from '../config/paths.js';

export type Database = BetterSqlite3.Database;

/** @param onOpen runs before the migrations: the health check, which must meet damage before they do. */
export function openDatabase(onOpen?: (db: Database) => void): Database {
  // Ensure the data directory exists — better-sqlite3 will not create the
  // parent directory, and on a fresh install nothing else has created it yet.
  ensureLaymanDataDir();
  const dbPath = laymanDbPath();
  const db = new BetterSqlite3(dbPath);

  /*
   * DELETE, not WAL — deliberately, and the reason matters.
   *
   * The database lives at ~/.local/share/layman/layman.db, which in the normal
   * Docker deployment is a *bind mount* into the container (docker-compose.yml
   * mounts ${HOME}/.local/share/layman). On macOS that mount is FUSE-backed
   * (virtiofs / gRPC-FUSE), and WAL mode depends on two things such mounts do
   * not reliably provide:
   * a shared-memory `-shm` file coordinated via mmap, and POSIX advisory locks
   * with correct cross-process semantics. Running WAL over one is a documented
   * way to corrupt a SQLite database.
   *
   * This is not hypothetical here: on 2026-08-05 this database was found
   * malformed (`btreeInitPage() returns error code 11` on two pages of
   * recorded_events, plus three indexes with wrong entry counts). It was
   * recovered in full via `sqlite3 .recover` with zero rows lost, and the
   * journal mode changed to DELETE at the same time.
   *
   * The cost is that writers take an exclusive lock for the duration of a
   * transaction instead of appending to a WAL. Layman has exactly one writer
   * process and writes one small row per hook event, so this is not a
   * throughput concern — and correctness over a bind mount is worth far more
   * than write concurrency we do not use.
   *
   * If Layman is ever run natively (no container, real filesystem), WAL would
   * be safe and faster. Detect that before changing it back; do not simply
   * assume WAL is the better default.
   */
  try {
    db.pragma('journal_mode = DELETE');
    db.pragma('foreign_keys = ON');

    onOpen?.(db);
    applyMigrations(db);
  } catch (err) {
    // The recovery server may move this file next: no handle may be left on it.
    db.close();
    throw err;
  }
  return db;
}

export function applyMigrations(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recorded_sessions (
      session_id  TEXT PRIMARY KEY,
      cwd         TEXT NOT NULL DEFAULT '',
      agent_type  TEXT NOT NULL DEFAULT 'claude-code',
      started_at  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recorded_events (
      id            TEXT PRIMARY KEY,
      session_id    TEXT NOT NULL,
      type          TEXT NOT NULL,
      timestamp     INTEGER NOT NULL,
      agent_type    TEXT NOT NULL DEFAULT 'claude-code',
      data_json     TEXT NOT NULL,
      analysis_json TEXT,
      laymans_json  TEXT,
      risk_level    TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_recorded_events_session
      ON recorded_events(session_id, timestamp);

    CREATE TABLE IF NOT EXISTS recorded_qa (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id    TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      question    TEXT NOT NULL,
      answer      TEXT NOT NULL,
      model       TEXT,
      tokens_in   INTEGER,
      tokens_out  INTEGER,
      latency_ms  INTEGER,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookmark_folders (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookmarks (
      id          TEXT PRIMARY KEY,
      folder_id   TEXT REFERENCES bookmark_folders(id) ON DELETE SET NULL,
      session_id  TEXT NOT NULL,
      name        TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_bookmarks_folder
      ON bookmarks(folder_id, sort_order);

    CREATE INDEX IF NOT EXISTS idx_recorded_events_type
      ON recorded_events(type);

    CREATE TABLE IF NOT EXISTS highlight_folders (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS highlights (
      id                TEXT PRIMARY KEY,
      folder_id         TEXT REFERENCES highlight_folders(id) ON DELETE SET NULL,
      session_id        TEXT NOT NULL,
      prompt_event_id   TEXT NOT NULL,
      response_event_id TEXT NOT NULL,
      name              TEXT NOT NULL,
      sort_order        INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_highlights_folder
      ON highlights(folder_id, sort_order);
  `);

  // Migration: add session metadata columns
  const columns = db.prepare("PRAGMA table_info(recorded_sessions)").all() as Array<{ name: string }>;
  const colNames = new Set(columns.map(c => c.name));
  if (!colNames.has('session_model'))
    db.exec("ALTER TABLE recorded_sessions ADD COLUMN session_model TEXT");
  if (!colNames.has('session_model_display_name'))
    db.exec("ALTER TABLE recorded_sessions ADD COLUMN session_model_display_name TEXT");
  if (!colNames.has('session_name'))
    db.exec("ALTER TABLE recorded_sessions ADD COLUMN session_name TEXT");
  if (!colNames.has('source'))
    db.exec("ALTER TABLE recorded_sessions ADD COLUMN source TEXT DEFAULT 'live'");

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
  recordMigration(db, 1);

  applySyncMigration(db);
  recordMigration(db, 2);

  applyNetMigration(db);
  recordMigration(db, 3);

  // Migration 4 — glove v3: the last filter grant Layman saw, so a revoked grant
  // (which glove records nowhere) still reads as revoked after a restart, and
  // whether its control directory was seen under that grant. Local only, like the rest of the network rollups.
  addColumn(db, 'net_sessions', 'filter_since', 'filter_since TEXT');
  addColumn(db, 'net_sessions', 'filter_saw_dir', 'filter_saw_dir INTEGER NOT NULL DEFAULT 0');
  recordMigration(db, 4);

  // Migration 5 — whether a kept destination is a hop (the llm hop to llm-auth), so a
  // history-only one stays a local link instead of an unresolved cloud destination on the Map.
  addColumn(db, 'net_destinations', 'hop', 'hop INTEGER NOT NULL DEFAULT 0');
  recordMigration(db, 5);

  // Migration 6 — a time axis for the glove network rollups: per-hour traffic per destination, run and tool, and
  // the gate's collector runs (a `glove up` to its `glove down`), so the views can offer runs and
  // an activity calendar after glove has deleted the files. `hours_kept` tells rows kept before
  // this apart from a session that had no traffic. Local only, like the rest of the network rollups.
  applyNetTimeMigration(db);
  addColumn(db, 'net_sessions', 'hours_kept', 'hours_kept INTEGER NOT NULL DEFAULT 0');
  recordMigration(db, 6);

  // Migration 7 — the gate service a kept destination was reached through (`browser-egress`, …), so a
  // history-only one is drawn through its gate in Topology instead of as the harness's own traffic.
  // Rows kept before this have none; the store infers it from the tool where only one gate fits.
  addColumn(db, 'net_destinations', 'service', 'service TEXT');
  recordMigration(db, 7);

  applyKnowledgeMigration(db);
  recordMigration(db, 8);

  applyKnowledgeThreadMigration(db);
  recordMigration(db, 9);

  applyKnowledgeNotesMigration(db);
  recordMigration(db, 10);
}

/**
 * Migration 10 — Knowledge notes (`knowledge/notes.ts`): what the person taught the tab, the source of
 * truth for the attested facts the store renders from them. `query_id` is the exchange a note was
 * made in (null when written in Settings). **Deliberately not synced**, like the kept questions
 * (migration 8): no triggers and no SYNC_ENTITIES entry, because a note says what one person believes.
 */
export function applyKnowledgeNotesMigration(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_notes (
      id          TEXT PRIMARY KEY,
      text        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      query_id    TEXT
    );
  `);
}

/**
 * Migration 9 — Knowledge conversations: a kept question is an exchange in a thread. `thread_id` is
 * the thread's first question's id (a first question has its own), `parent_id` the exchange it
 * follows (null for the first), `reanswer_of` the exchange whose checked facts it answered again
 * (else null), `model_choice` the model asked for (`''`: Settings' model). Rows kept before this are
 * each a thread of one. Still local only: no triggers and no SYNC_ENTITIES entry (migration 8).
 */
export function applyKnowledgeThreadMigration(db: Database): void {
  addColumn(db, 'knowledge_queries', 'thread_id', 'thread_id TEXT');
  addColumn(db, 'knowledge_queries', 'parent_id', 'parent_id TEXT');
  addColumn(db, 'knowledge_queries', 'reanswer_of', 'reanswer_of TEXT');
  addColumn(db, 'knowledge_queries', 'model_choice', "model_choice TEXT NOT NULL DEFAULT ''");
  db.exec(`
    UPDATE knowledge_queries SET thread_id = id WHERE thread_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_knowledge_queries_thread ON knowledge_queries(thread_id, asked_at);
  `);
}

/**
 * Migration 8 — the questions asked in the Knowledge tab, kept (`knowledge/queries.ts`).
 * **Deliberately not synced**, like the network rollups (migrations 3 and 6): no triggers and no
 * SYNC_ENTITIES entry. A row says what one person asked and what came back; it must not travel to
 * a central instance or any other host.
 */
export function applyKnowledgeMigration(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_queries (
      id          TEXT PRIMARY KEY,
      asked_at    INTEGER NOT NULL,
      question    TEXT NOT NULL,
      scope_json  TEXT NOT NULL,
      status      TEXT NOT NULL,          -- running | done | failed
      answer      TEXT,
      model       TEXT,
      tokens_in   INTEGER,
      tokens_out  INTEGER,
      latency_ms  INTEGER,
      trace_json  TEXT NOT NULL,          -- { steps, facts, queries, coverage, left, missing }
      error       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_queries_asked ON knowledge_queries(asked_at DESC);
  `);
}

/**
 * Migration 6 — the network rollups' time axis (`netobs/persist.ts`). One row per destination
 * per hour it was active and one per collector run. **Deliberately not synced**, for the same
 * reason as migration 3: no triggers and no SYNC_ENTITIES entry.
 */
export function applyNetTimeMigration(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS net_hours (
      token       TEXT NOT NULL,
      hour        INTEGER NOT NULL,
      run         TEXT NOT NULL DEFAULT '',
      dest_key    TEXT NOT NULL,
      tool        TEXT NOT NULL DEFAULT '',
      hop         INTEGER NOT NULL DEFAULT 0,
      bytes_up    INTEGER NOT NULL DEFAULT 0,
      bytes_down  INTEGER NOT NULL DEFAULT 0,
      flows       INTEGER NOT NULL DEFAULT 0,
      blocked     INTEGER NOT NULL DEFAULT 0,
      blocked_guard INTEGER NOT NULL DEFAULT 0,
      blocked_rule  INTEGER NOT NULL DEFAULT 0,
      direct      INTEGER NOT NULL DEFAULT 0,
      first_t     INTEGER NOT NULL,
      last_t      INTEGER NOT NULL,
      -- run '' is "outside any collector run" and tool '' "none": key columns, so not NULL.
      PRIMARY KEY (token, hour, run, dest_key, tool)
    );

    CREATE TABLE IF NOT EXISTS net_runs (
      token       TEXT NOT NULL,
      run         TEXT NOT NULL,
      started     INTEGER NOT NULL,
      ended       INTEGER,
      inferred    INTEGER NOT NULL DEFAULT 0,
      -- What moved during a run is summed from its hours, so it is not kept twice.
      PRIMARY KEY (token, run)
    );
  `);
}

/**
 * Migration 3 — glove network rollups (`netobs/persist.ts`): one row per glove session and one per destination, never
 * per flow. **Deliberately not synced**: no triggers and no SYNC_ENTITIES entry.
 * These rows describe one host's sandbox traffic — where it browsed — and must
 * not travel to a central instance or any other host.
 */
export function applyNetMigration(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS net_sessions (
      token            TEXT PRIMARY KEY,
      env              TEXT NOT NULL,
      session_name     TEXT NOT NULL,
      first_seen       INTEGER NOT NULL,
      last_seen        INTEGER NOT NULL,
      watermark        INTEGER NOT NULL,
      bytes_up         INTEGER NOT NULL DEFAULT 0,
      bytes_down       INTEGER NOT NULL DEFAULT 0,
      flows            INTEGER NOT NULL DEFAULT 0,
      blocked          INTEGER NOT NULL DEFAULT 0,
      blocked_guard    INTEGER NOT NULL DEFAULT 0,
      blocked_rule     INTEGER NOT NULL DEFAULT 0,
      blocked_default  INTEGER NOT NULL DEFAULT 0,
      direct_flows     INTEGER NOT NULL DEFAULT 0,
      last_exit_json   TEXT,
      last_status_json TEXT,
      session_json     TEXT,
      carry_json       TEXT
    );

    CREATE TABLE IF NOT EXISTS net_destinations (
      token       TEXT NOT NULL,
      host        TEXT NOT NULL,
      port        INTEGER NOT NULL DEFAULT 0,
      group_key   TEXT NOT NULL,
      last_ip     TEXT,
      scope       TEXT,
      resolution  TEXT,
      tool        TEXT,
      first_seen  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL,
      bytes_up    INTEGER NOT NULL DEFAULT 0,
      bytes_down  INTEGER NOT NULL DEFAULT 0,
      flows       INTEGER NOT NULL DEFAULT 0,
      blocked     INTEGER NOT NULL DEFAULT 0,
      last_state  TEXT,
      PRIMARY KEY (token, host, port)
    );
  `);
}

function recordMigration(db: Database, version: number): void {
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    .run(version, Date.now());
}

function addColumn(db: Database, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

/**
 * Migration 2 — multi-host sync scaffolding (schema only; no host backfill).
 *
 * See CLAUDE.md → Multi-host sync. Structural DDL lives here and is
 * idempotent; the row backfill (host_id / sync_id / updated_at and the local
 * sync_hosts row) runs from `ensureHostIdentity()` once the host id is known,
 * because the triggers and backfill both read `sync_state.hostId`.
 *
 * Every recorded-data write is captured by AFTER INSERT/UPDATE/DELETE triggers
 * into `sync_log`, so no scattered write site (recorder, bookmarks, highlights,
 * raw UPDATEs in server.ts / pii/purge.ts) needs instrumenting to be journaled.
 */
export function applySyncMigration(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT);

    CREATE TABLE IF NOT EXISTS sync_hosts (
      host_id        TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      kind           TEXT NOT NULL,
      platform       TEXT, layman_version TEXT,
      first_seen     INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      session_count  INTEGER NOT NULL DEFAULT 0,
      event_count    INTEGER NOT NULL DEFAULT 0,
      content_bytes  INTEGER NOT NULL DEFAULT 0,
      first_activity INTEGER, last_activity INTEGER
    );

    CREATE TABLE IF NOT EXISTS sync_peers (
      token_hash     TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      host_id        TEXT,
      created_at     INTEGER NOT NULL,
      last_seen_at   INTEGER, last_push_seq INTEGER, last_pull_seq INTEGER,
      interval_seconds INTEGER,
      revoked_at     INTEGER,
      last_error     TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_log (
      seq            INTEGER PRIMARY KEY AUTOINCREMENT,
      kind           TEXT NOT NULL,
      entity_id      TEXT NOT NULL,
      origin_host_id TEXT NOT NULL,
      op             TEXT NOT NULL,
      session_id     TEXT,
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_log_origin ON sync_log(origin_host_id, seq);
    CREATE INDEX IF NOT EXISTS idx_sync_log_entity ON sync_log(kind, entity_id);

    CREATE TABLE IF NOT EXISTS sync_suppressions (
      kind TEXT NOT NULL, entity_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (kind, entity_id));
  `);

  addColumn(db, 'recorded_sessions', 'host_id', 'host_id TEXT');
  addColumn(db, 'recorded_sessions', 'updated_at', 'updated_at INTEGER');
  addColumn(db, 'bookmark_folders', 'host_id', 'host_id TEXT');
  addColumn(db, 'bookmark_folders', 'updated_at', 'updated_at INTEGER');
  addColumn(db, 'bookmarks', 'host_id', 'host_id TEXT');
  addColumn(db, 'bookmarks', 'updated_at', 'updated_at INTEGER');
  addColumn(db, 'highlight_folders', 'host_id', 'host_id TEXT');
  addColumn(db, 'highlight_folders', 'updated_at', 'updated_at INTEGER');
  addColumn(db, 'highlights', 'host_id', 'host_id TEXT');
  addColumn(db, 'highlights', 'updated_at', 'updated_at INTEGER');
  addColumn(db, 'recorded_qa', 'sync_id', 'sync_id TEXT');

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_recorded_qa_sync_id ON recorded_qa(sync_id);
    CREATE INDEX IF NOT EXISTS idx_recorded_sessions_host ON recorded_sessions(host_id);
  `);

  createSyncTriggers(db);
}

// `now` in milliseconds, matching every other timestamp in the DB.
const NOW_MS = `CAST(strftime('%s','now') AS INTEGER) * 1000`;
const LOCAL_HOST = `(SELECT value FROM sync_state WHERE key = 'hostId')`;

/**
 * Journal triggers. Two shapes:
 *  - a "host default" trigger back-fills the local host id on insert so no
 *    existing INSERT site needs to set host_id;
 *  - "log" triggers append an upsert/delete entry to sync_log with the row's
 *    true origin. Ordering: the default-host trigger is created before the log
 *    triggers so it fires first; the extra log row its UPDATE produces dedupes
 *    away at read/compaction time.
 */
function createSyncTriggers(db: Database): void {
  const stmts: string[] = [];

  // ── Curation tables (host_id + id) ────────────────────────────────────────
  const curation: Array<{ table: string; kind: string; hasSession: boolean }> = [
    { table: 'bookmark_folders', kind: 'bookmark_folder', hasSession: false },
    { table: 'bookmarks', kind: 'bookmark', hasSession: true },
    { table: 'highlight_folders', kind: 'highlight_folder', hasSession: false },
    { table: 'highlights', kind: 'highlight', hasSession: true },
  ];
  const abbr: Record<string, string> = {
    bookmark_folders: 'bmf', bookmarks: 'bm',
    highlight_folders: 'hlf', highlights: 'hl',
  };
  for (const { table, kind, hasSession } of curation) {
    const t = abbr[table];
    const sess = (ref: 'NEW' | 'OLD') => (hasSession ? `${ref}.session_id` : 'NULL');
    stmts.push(`
      CREATE TRIGGER IF NOT EXISTS trg_${t}_host_default AFTER INSERT ON ${table}
      WHEN NEW.host_id IS NULL BEGIN
        UPDATE ${table} SET host_id = ${LOCAL_HOST} WHERE id = NEW.id;
      END;`);
    stmts.push(`
      CREATE TRIGGER IF NOT EXISTS trg_${t}_log_ins AFTER INSERT ON ${table} BEGIN
        INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
        VALUES ('${kind}', NEW.id, COALESCE(NEW.host_id, ${LOCAL_HOST}), 'upsert', ${sess('NEW')}, ${NOW_MS});
      END;`);
    stmts.push(`
      CREATE TRIGGER IF NOT EXISTS trg_${t}_log_upd AFTER UPDATE ON ${table} BEGIN
        INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
        VALUES ('${kind}', NEW.id, COALESCE(NEW.host_id, ${LOCAL_HOST}), 'upsert', ${sess('NEW')}, ${NOW_MS});
      END;`);
    stmts.push(`
      CREATE TRIGGER IF NOT EXISTS trg_${t}_log_del AFTER DELETE ON ${table} BEGIN
        INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
        VALUES ('${kind}', OLD.id, COALESCE(OLD.host_id, ${LOCAL_HOST}), 'delete', ${sess('OLD')}, ${NOW_MS});
      END;`);
  }

  // ── recorded_sessions ─────────────────────────────────────────────────────
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_host_default AFTER INSERT ON recorded_sessions
    WHEN NEW.host_id IS NULL BEGIN
      UPDATE recorded_sessions SET host_id = ${LOCAL_HOST} WHERE session_id = NEW.session_id;
    END;`);
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_log_ins AFTER INSERT ON recorded_sessions BEGIN
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('session', NEW.session_id, COALESCE(NEW.host_id, ${LOCAL_HOST}), 'upsert', NEW.session_id, ${NOW_MS});
    END;`);
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_log_upd AFTER UPDATE ON recorded_sessions BEGIN
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('session', NEW.session_id, COALESCE(NEW.host_id, ${LOCAL_HOST}), 'upsert', NEW.session_id, ${NOW_MS});
    END;`);
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_log_del AFTER DELETE ON recorded_sessions BEGIN
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('session', OLD.session_id, COALESCE(OLD.host_id, ${LOCAL_HOST}), 'delete', OLD.session_id, ${NOW_MS});
    END;`);

  // ── recorded_events (origin via session join; no host_id column; no DELETE trigger) ──
  const eventOrigin = `COALESCE((SELECT host_id FROM recorded_sessions WHERE session_id = NEW.session_id), ${LOCAL_HOST})`;
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_events_log_ins AFTER INSERT ON recorded_events BEGIN
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('event', NEW.id, ${eventOrigin}, 'upsert', NEW.session_id, ${NOW_MS});
    END;`);
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_events_log_upd AFTER UPDATE OF type, data_json, analysis_json, laymans_json, risk_level ON recorded_events BEGIN
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('event', NEW.id, ${eventOrigin}, 'upsert', NEW.session_id, ${NOW_MS});
    END;`);

  // ── recorded_qa (entity is the portable sync_id, not the local integer id) ──
  // The portable id is assigned in the log trigger's own body rather than a
  // separate default trigger: a sibling AFTER INSERT trigger does not see the
  // other's UPDATE, but statements within one trigger body run in order, so the
  // INSERT below reads the sync_id the UPDATE above just set. Applier-supplied
  // rows already carry a sync_id and keep it (the `IS NULL` guard).
  const qaOrigin = `COALESCE((SELECT host_id FROM recorded_sessions WHERE session_id = NEW.session_id), ${LOCAL_HOST})`;
  const qaSyncId = `(SELECT sync_id FROM recorded_qa WHERE id = NEW.id)`;
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_qa_log_ins AFTER INSERT ON recorded_qa BEGIN
      UPDATE recorded_qa SET sync_id = lower(hex(randomblob(16))) WHERE id = NEW.id AND sync_id IS NULL;
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('qa', ${qaSyncId}, ${qaOrigin}, 'upsert', NEW.session_id, ${NOW_MS});
    END;`);
  stmts.push(`
    CREATE TRIGGER IF NOT EXISTS trg_qa_log_upd AFTER UPDATE OF question, answer ON recorded_qa BEGIN
      INSERT INTO sync_log(kind, entity_id, origin_host_id, op, session_id, created_at)
      VALUES ('qa', ${qaSyncId}, ${qaOrigin}, 'upsert', NEW.session_id, ${NOW_MS});
    END;`);

  for (const s of stmts) db.exec(s);
}
