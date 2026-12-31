import BetterSqlite3 from 'better-sqlite3';
import { filterPii, redactString, redactValue } from '../pii/filter.js';
import type { EventData } from '../events/types.js';
import { applyMigrations, type Database } from './database.js';
import { salvage, type Column, type Range, type TableShape, type Value } from './salvage.js';

/**
 * Makes a new database from a copy of a damaged one. A program of its own, started by `rebuild.ts`: it
 * works for seconds without a pause, can be ended at any point, and may open plain file handles, which
 * in the server's process would drop its locks.
 *
 * The new file has this version's schema. Rows go in without triggers, or each would be journaled again
 * and sent to every sync peer.
 */

export interface RebuildRequest {
  /** A copy of the damaged file, which may be written to: a journal beside it is rolled back first. */
  source: string;
  /** The new file. Must not exist. */
  out: string;
  /** A sound backup of the same database, to fill gaps from. */
  backup: string | null;
  /** The PII filter is on: what comes from the backup goes through it, since it may be from before a purge. */
  redact: boolean;
}

export interface Lost {
  rows: number;
  /** Nothing readable lists what was there, so there may be more. */
  atLeast: boolean;
}

export interface RebuildResult {
  counts: { sessions: number; events: number };
  /** Of those, taken from the backup. */
  fromBackup: { sessions: number; events: number };
  lost: { sessions: Lost; events: Lost; /** Bookmarks, highlights, questions, notes, network totals. */ other: Lost };
  /** The highest number the sync journal had given when the copy was made. What came later is added at the swap. */
  journalSeq: number;
}

export type RebuildStage = 'reading' | 'filling' | 'checking';
/** One JSON line each on stdout. */
export type RebuildMessage = { stage: RebuildStage; done: number } | { result: RebuildResult } | { error: string };

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Never filled from a backup: a journal line would be in the wrong place, and a revoked sync token would
 * work again. Nor counted as lost to the user, who never sees them.
 */
const HOUSEKEEPING = /^(sync_|schema_migrations$)/;

/** The columns `executePurge` redacts, and a few that hold the same kind of text. */
const TEXT_WITH_PII: Record<string, string[]> = {
  recorded_sessions: ['cwd', 'session_name'],
  recorded_qa: ['question', 'answer'],
  knowledge_queries: ['question', 'answer', 'error'], knowledge_notes: ['text'],
  bookmarks: ['name'], bookmark_folders: ['name'],
  highlights: ['name'], highlight_folders: ['name'],
};

/** What the sync journal calls a table's rows, and the column that names one. */
export const JOURNALED: Record<string, { table: string; key: string }> = {
  session: { table: 'recorded_sessions', key: 'session_id' },
  event: { table: 'recorded_events', key: 'id' },
  qa: { table: 'recorded_qa', key: 'sync_id' },
  bookmark: { table: 'bookmarks', key: 'id' },
  bookmark_folder: { table: 'bookmark_folders', key: 'id' },
  highlight: { table: 'highlights', key: 'id' },
  highlight_folder: { table: 'highlight_folders', key: 'id' },
};

export function shapeOf(db: Database, table: string): TableShape {
  const info = db.prepare('SELECT name, type, "notnull", pk, dflt_value AS dflt FROM pragma_table_info(?)').all(table) as
    Array<{ name: string; type: string; notnull: number; pk: number; dflt: string | null }>;
  const columns: Column[] = info.map((c) => ({ ...c, notnull: c.notnull === 1, pk: c.pk > 0 }));
  const keys = info.filter((c) => c.pk > 0);
  const alias = keys.length === 1 && keys[0].type.toUpperCase() === 'INTEGER' ? info.indexOf(keys[0]) : -1;
  return { name: table, columns, alias };
}

const tableNames = (db: Database, schema = 'main') =>
  db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).pluck().all() as string[];

/** Runs `fn` with no trigger on the database, and puts them back. */
export function withoutTriggers(db: Database, fn: () => void): void {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
  for (const t of triggers) db.exec(`DROP TRIGGER ${quote(t.name)}`);
  fn();
  for (const t of triggers) db.exec(t.sql);
}

interface Source {
  shapes: TableShape[];
  roots: Map<string, number>;
  sequence: number | null;
}

/** What the damaged file says of itself, or null when that part of it cannot be read. */
function describe(path: string): Source | null {
  let db: Database | null = null;
  try {
    // Opened to write: a journal beside it is rolled back by the first read, whatever else is wrong.
    db = new BetterSqlite3(path, { fileMustExist: true });
    const rows = db.prepare("SELECT name, rootpage FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; rootpage: number }>;
    if (!rows.some((r) => r.name === 'recorded_events')) return null;
    let sequence: number | null = null;
    try {
      sequence = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_log'").pluck().get() as number | undefined) ?? null;
    } catch {
      // Known from the rows instead.
    }
    return { shapes: rows.map((r) => shapeOf(db!, r.name)), roots: new Map(rows.map((r) => [r.name, r.rootpage])), sequence };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Room for what a newer Layman added, so that rebuilding under an older one loses nothing. */
function widen(db: Database, source: Source): void {
  const here = new Set(tableNames(db));
  for (const t of source.shapes) {
    const type = (c: Column) => (/^\w*$/.test(c.type) ? c.type : '');
    if (!here.has(t.name)) {
      const keys = t.columns.filter((c) => c.pk).map((c) => quote(c.name));
      const columns = t.columns.map((c, i) => `${quote(c.name)} ${type(c)}${i === t.alias ? ' PRIMARY KEY' : ''}`);
      if (t.alias < 0 && keys.length > 0) columns.push(`PRIMARY KEY (${keys.join(', ')})`);
      db.exec(`CREATE TABLE ${quote(t.name)} (${columns.join(', ')})`);
      continue;
    }
    const known = new Set(shapeOf(db, t.name).columns.map((c) => c.name));
    for (const c of t.columns) if (!known.has(c.name)) db.exec(`ALTER TABLE ${quote(t.name)} ADD COLUMN ${quote(c.name)} ${type(c)}`);
  }
}

/** Puts a row in under its own rowid, by column name. False when it could not be. */
function inserter(db: Database, shape: TableShape): (rowid: bigint, values: Value[]) => 'added' | 'there' | false {
  const names = shape.columns.map((c) => quote(c.name));
  if (shape.alias < 0) names.push('rowid');
  const insert = db.prepare(`INSERT OR IGNORE INTO ${quote(shape.name)} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
  const has = db.prepare(`SELECT 1 FROM ${quote(shape.name)} WHERE rowid = ?`);
  return (rowid, values) => insert.run(shape.alias < 0 ? [...values, rowid] : values).changes > 0 ? 'added' : has.get(rowid) !== undefined && 'there';
}

/** The columns, by number, that should hold JSON and do not. */
export function brokenJson(columns: Column[], values: readonly unknown[]): number[] {
  return columns.flatMap((c, i) => {
    const v = values[i];
    if (!c.name.endsWith('_json') || v === null || v === undefined) return [];
    try {
      if (typeof v !== 'string') return [i];
      JSON.parse(v);
      return [];
    } catch {
      return [i];
    }
  });
}

/**
 * Makes unusable JSON impossible: damage inside a long text goes unseen by SQLite, and would throw
 * wherever the row is read. Null where the column allows it; otherwise the row is given up.
 */
function soundJson(columns: Column[], values: Value[]): Value[] | null {
  for (const i of brokenJson(columns, values)) {
    if (columns[i].notnull) return null;
    values[i] = null;
  }
  return values;
}

interface Missing {
  rowids: Set<number>;
  /** One index at least could be read to its end. */
  complete: boolean;
  /** What the primary key's index says those rows are called. A rowid is given again after a delete. */
  keys: Map<number, string>;
}

/** Rows found on pages that nothing led to, by table: they may be deleted ones. */
type Strays = ReadonlyMap<string, Set<number>>;

const keyColumns = (shape: TableShape) => shape.columns.filter((c) => c.pk).map((c) => c.name);
const keyOf = (columns: string[], row: Record<string, unknown>) => JSON.stringify(columns.map((c) => row[c]));

/**
 * Compares the new file with the damaged one's own indexes: what they list and it does not have is
 * missing. A stray row that they do not list was deleted, and is taken out again.
 */
function compareWithIndexes(db: Database, path: string, tables: string[], strays: Strays): Map<string, Missing> {
  const found = new Map<string, Missing>();
  for (const t of tables) found.set(t, { rowids: new Set(), complete: false, keys: new Map() });
  try {
    db.prepare('ATTACH ? AS damaged').run(path);
  } catch {
    return found;
  }
  try {
    const indexes = db.prepare("SELECT name, tbl_name AS tbl FROM damaged.sqlite_master WHERE type = 'index'").all() as Array<{ name: string; tbl: string }>;
    for (const [tbl, entry] of found) {
      const stray = strays.get(tbl);
      let unlisted = null as Set<number> | null;
      const own = indexes.filter((i) => i.tbl === tbl);
      for (const { name } of own) {
        const listed = `SELECT rowid FROM damaged.${quote(tbl)} INDEXED BY ${quote(name)}`;
        try {
          for (const id of db.prepare(`${listed} EXCEPT SELECT rowid FROM main.${quote(tbl)}`).pluck().iterate()) entry.rowids.add(id as number);
          entry.complete = true;
          if (!stray?.size) continue;
          const not = db.prepare(`SELECT rowid FROM main.${quote(tbl)} EXCEPT ${listed}`).pluck().all() as number[];
          // One that lacks a row the table's tree led to is damaged as well, and proves nothing.
          if (!not.every((id) => stray.has(id))) continue;
          const before = unlisted;
          unlisted = new Set(before ? not.filter((id) => before.has(id)) : not);
        } catch {
          // Damaged too: what it lists up to there still counts.
          try {
            const has = db.prepare(`SELECT 1 FROM main.${quote(tbl)} WHERE rowid = ?`);
            for (const id of db.prepare(listed).pluck().iterate()) if (!has.get(id)) entry.rowids.add(id as number);
          } catch { /* The end of what can be read. */ }
        }
      }
      if (unlisted) removeRows(db, tbl, unlisted);

      const key = own.find((i) => i.name.startsWith('sqlite_autoindex_'));
      if (!key || entry.rowids.size === 0) continue;
      const columns = keyColumns(shapeOf(db, tbl));
      try {
        const rows = db.prepare(`SELECT rowid AS _rowid, ${columns.map(quote).join(', ')} FROM damaged.${quote(tbl)} INDEXED BY ${quote(key.name)}`).iterate();
        for (const row of rows as Iterable<Record<string, unknown>>) {
          if (entry.rowids.has(row._rowid as number)) entry.keys.set(row._rowid as number, keyOf(columns, row));
        }
      } catch { /* The end of what can be read. */ }
    }
  } catch {
    // No list of indexes.
  } finally {
    db.exec('DETACH damaged');
  }
  return found;
}

function removeRows(db: Database, table: string, rowids: Iterable<number>): void {
  const remove = db.prepare(`DELETE FROM main.${quote(table)} WHERE rowid = ?`);
  for (const id of rowids) remove.run(id);
}

/**
 * Whether the sync journal says that a row was deleted. Deleting a session deletes its events and
 * questions, without a line for each: those with a line from after it were recorded again since.
 */
function deletions(db: Database): (table: string, row: Record<string, unknown>) => boolean {
  const deleted = new Set(db.prepare(`SELECT kind || ':' || entity_id FROM
    (SELECT kind, entity_id, op, MAX(seq) FROM sync_log GROUP BY kind, entity_id) WHERE op = 'delete'`).pluck().all() as string[]);
  const sessions = new Map(db.prepare("SELECT entity_id, MAX(seq) FROM sync_log WHERE kind = 'session' AND op = 'delete' GROUP BY entity_id").raw().all() as Array<[string, number]>);
  const written = new Map(sessions.size === 0 ? [] : db.prepare(`SELECT kind || ':' || entity_id, MAX(seq) FROM sync_log WHERE kind IN ('event', 'qa')
    AND session_id IN (SELECT entity_id FROM sync_log WHERE kind = 'session' AND op = 'delete') GROUP BY kind, entity_id`).raw().all() as Array<[string, number]>);
  const kinds = new Map(Object.entries(JOURNALED).map(([kind, { table, key }]) => [table, { kind, key }]));
  return (table, row) => {
    const k = kinds.get(table);
    if (!k) return false;
    const name = `${k.kind}:${String(row[k.key])}`;
    if (deleted.has(name)) return true;
    const at = k.kind === 'event' || k.kind === 'qa' ? sessions.get(String(row.session_id)) : undefined;
    if (at === undefined) return false;
    const line = written.get(name);
    return line === undefined ? deleted.has(`session:${String(row.session_id)}`) : line < at;
  };
}

/** A row of a backup with the PII filter applied, as if it were recorded now. */
function redactRow(table: string, row: Record<string, Value>): void {
  for (const c of TEXT_WITH_PII[table] ?? []) if (typeof row[c] === 'string') row[c] = redactString(row[c]);
  for (const [c, v] of Object.entries(row)) {
    if (!c.endsWith('_json') || typeof v !== 'string') continue;
    const parsed = JSON.parse(v) as unknown;
    row[c] = JSON.stringify(table === 'recorded_events' && c === 'data_json' ? filterPii(parsed as EventData) : redactValue(parsed));
  }
}

const inRanges = (id: number, ranges: Range[]) => ranges.some(([from, to]) => BigInt(id) >= from && BigInt(id) <= to);

/**
 * Take from the backup the rows that could not be read, and no others: a row that is simply not there
 * any more was deleted. Where an index still lists what the table had, that is the answer; otherwise
 * it is what lies in a gap, less what the sync journal says was deleted.
 */
function fill(
  db: Database, backup: string, redact: boolean, missing: ReadonlyMap<string, Missing>, gaps: ReadonlyMap<string, Range[]>,
  wasDeleted: ReturnType<typeof deletions>,
): Map<string, number> {
  const filled = new Map<string, number>();
  db.prepare('ATTACH ? AS backup').run(backup);
  try {
    for (const table of tableNames(db, 'backup')) {
      const list = missing.get(table);
      const ranges = gaps.get(table) ?? [];
      if (HOUSEKEEPING.test(table) || !list || (list.rowids.size === 0 && (list.complete || ranges.length === 0))) continue;
      const shape = shapeOf(db, table);
      const theirs = new Set(db.prepare('SELECT name FROM pragma_table_info(?, ?)').pluck().all(table, 'backup') as string[]);
      const shared = shape.columns.filter((c) => theirs.has(c.name));
      const columns = shared.map((c) => quote(c.name)).join(', ');
      const key = keyColumns(shape);
      const ids = new Set(list.rowids);
      if (!list.complete) {
        for (const id of db.prepare(`SELECT rowid FROM backup.${quote(table)} EXCEPT SELECT rowid FROM main.${quote(table)}`).pluck().iterate() as Iterable<number>) {
          if (inRanges(id, ranges)) ids.add(id);
        }
      }
      const read = db.prepare(`SELECT ${columns} FROM backup.${quote(table)} WHERE rowid = ?`).raw();
      const alias = shape.alias >= 0;
      const insert = db.prepare(`INSERT OR IGNORE INTO main.${quote(table)} (${columns}${alias ? '' : ', rowid'})
        VALUES (${[...shared, ...(alias ? [] : ['rowid'])].map(() => '?').join(', ')})`);
      let n = 0;
      for (const id of ids) {
        const values = read.get(id) as Value[] | undefined;
        // integrity_check does not look at JSON.
        if (!values || !soundJson(shared, values)) continue;
        const row = Object.fromEntries(shared.map((c, i) => [c.name, values[i]])) as Record<string, Value>;
        const name = list.keys.get(id);
        if ((name !== undefined && name !== keyOf(key, row)) || wasDeleted(table, row)) continue;
        if (redact) redactRow(table, row);
        const added = insert.run(...shared.map((c) => row[c.name]), ...(alias ? [] : [BigInt(id)])).changes;
        n += added;
        if (added) list.rowids.delete(id);
      }
      if (n > 0) filled.set(table, n);
    }
  } finally {
    db.exec('DETACH backup');
  }
  return filled;
}

/** Things that point at a row which is gone. @param sessionsLost else events without a session were so before, and stay hidden. */
function mendReferences(db: Database, sessionsLost: boolean): void {
  db.exec(`
    UPDATE bookmarks SET folder_id = NULL WHERE folder_id NOT IN (SELECT id FROM bookmark_folders);
    UPDATE highlights SET folder_id = NULL WHERE folder_id NOT IN (SELECT id FROM highlight_folders);
  `);
  // Events are reached only through their session. The journal knows which machine it came from; it has no index
  // yet, so it is read once, not once per session.
  if (sessionsLost) db.exec(`
    INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen, host_id)
      SELECT e.session_id, '', e.agent, e.first, e.last, l.host
      FROM (
        SELECT session_id, MAX(agent_type) AS agent, MIN(timestamp) AS first, MAX(timestamp) AS last FROM recorded_events
        WHERE session_id NOT IN (SELECT session_id FROM recorded_sessions)
          AND session_id NOT IN (SELECT entity_id FROM
            (SELECT entity_id, op, MAX(seq) FROM sync_log WHERE kind = 'session' GROUP BY entity_id) WHERE op = 'delete')
        GROUP BY session_id
      ) e
      LEFT JOIN (
        SELECT session_id, MAX(origin_host_id) AS host FROM sync_log WHERE kind IN ('event', 'session') GROUP BY session_id
      ) l ON l.session_id = e.session_id;
  `);
}

export function rebuild({ source, out, backup, redact }: RebuildRequest, tell: (stage: RebuildStage, done: number) => void = () => {}): RebuildResult {
  const said = describe(source);
  const db = new BetterSqlite3(out);
  try {
    // Nobody reads this file before it is whole, and one that was cut short is thrown away.
    db.pragma('journal_mode = OFF');
    db.pragma('synchronous = OFF');
    db.pragma('foreign_keys = OFF');
    applyMigrations(db);
    db.exec('DELETE FROM schema_migrations');
    if (said) widen(db, said);

    const shapes = said?.shapes ?? tableNames(db).map((t) => shapeOf(db, t));
    const gaps = new Map<string, Range[]>();
    const filled = new Map<string, number>();
    const missing = new Map<string, Missing>();
    const count = (table: string) => db.prepare(`SELECT COUNT(*) FROM ${quote(table)}`).pluck().get() as number;

    withoutTriggers(db, () => {
      // Made again at the end, which is faster than keeping them. A unique one is what refuses a row found twice.
      const indexes = db.prepare(`SELECT m.name, m.sql FROM sqlite_master m WHERE m.type = 'index' AND m.sql IS NOT NULL AND m.sql NOT LIKE 'CREATE UNIQUE%'`).all() as Array<{ name: string; sql: string }>;
      for (const i of indexes) db.exec(`DROP INDEX ${quote(i.name)}`);

      db.exec('BEGIN');
      const strays = new Map(shapes.map((s) => [s.name, new Set<number>()]));
      const put = new Map(shapes.map((s) => [s.name, inserter(db, s)]));
      const give = (t: TableShape, rowid: bigint, values: Value[], stray: boolean): boolean => {
        const row = soundJson(t.columns, values);
        const done = row && put.get(t.name)!(rowid, row);
        if (done === 'added' && stray) strays.get(t.name)!.add(Number(rowid));
        return Boolean(done);
      };
      const unsure: Array<{ tables: TableShape[]; rows: Array<{ rowid: bigint; values: Value[] }> }> = [];
      const read = salvage(source, {
        tables: shapes, roots: said?.roots ?? null, onRow: give,
        onAmbiguous: (tables, rows) => unsure.push({ tables, rows }),
        onProgress: (done) => tell('reading', done),
      });
      // Only the two folder tables look alike. Which one a page belongs to is known from what lies in its folders.
      const holds = (table: string) => new Set(db.prepare(`SELECT folder_id FROM ${table}`).pluck().all() as string[]);
      const inHighlights = unsure.length > 0 ? holds('highlights') : new Set<string>();
      for (const { tables, rows } of unsure) {
        const highlight = tables.find((t) => t.name === 'highlight_folders');
        const t = highlight && rows.some((r) => inHighlights.has(String(r.values[0]))) ? highlight : tables[0];
        for (const { rowid, values } of rows) give(t, rowid, [...values, ...t.columns.slice(values.length).map(() => null)], true);
      }
      db.exec('COMMIT');
      for (const [name, t] of read.tables) gaps.set(name, t.gaps);

      tell('filling', 0);
      for (const [t, m] of compareWithIndexes(db, source, shapes.map((s) => s.name), strays)) missing.set(t, m);
      const wasDeleted = deletions(db);
      for (const { table, key } of Object.values(JOURNALED)) {
        const ids = strays.get(table);
        if (!ids?.size) continue;
        const read = db.prepare(`SELECT rowid AS _rowid, ${key}${table === 'recorded_events' || table === 'recorded_qa' ? ', session_id' : ''} FROM ${table}`);
        removeRows(db, table, (read.all() as Array<Record<string, unknown>>).filter((r) => ids.has(r._rowid as number) && wasDeleted(table, r)).map((r) => r._rowid as number));
      }
      if (backup) {
        // ATTACH cannot be done inside a transaction, so each table's rows are written as they come: no journal, no wait.
        for (const [t, n] of fill(db, backup, redact, missing, gaps, wasDeleted)) filled.set(t, n);
      }
      mendReferences(db, (gaps.get('recorded_sessions')?.length ?? 0) > 0 || (missing.get('recorded_sessions')?.rowids.size ?? 0) > 0);
      for (const i of indexes) db.exec(i.sql);
    });
    applyMigrations(db);

    const seq = Math.max(said?.sequence ?? 0, (db.prepare('SELECT MAX(seq) FROM sync_log').pluck().get() as number | null) ?? 0);
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_log'").run();
    db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('sync_log', ?)").run(seq);

    tell('checking', 0);
    const problems = db.prepare('PRAGMA integrity_check(5)').pluck().all() as string[];
    if (problems[0] !== 'ok') throw new Error(`the rebuilt database is not sound (${problems[0]})`);

    const lostIn = (tables: string[]): Lost => tables.reduce<Lost>((sum, t) => {
      const m = missing.get(t);
      return { rows: sum.rows + (m?.rowids.size ?? 0), atLeast: sum.atLeast || (!m?.complete && (gaps.get(t)?.length ?? 0) > 0) };
    }, { rows: 0, atLeast: false });
    return {
      counts: { sessions: count('recorded_sessions'), events: count('recorded_events') },
      fromBackup: { sessions: filled.get('recorded_sessions') ?? 0, events: filled.get('recorded_events') ?? 0 },
      lost: {
        sessions: lostIn(['recorded_sessions']), events: lostIn(['recorded_events']),
        other: lostIn(shapes.map((s) => s.name).filter((n) => !HOUSEKEEPING.test(n) && n !== 'recorded_sessions' && n !== 'recorded_events')),
      },
      journalSeq: seq,
    };
  } finally {
    db.close();
  }
}

/** Set by `rebuild.ts`: importing this file must not run it. */
if (process.env.LAYMAN_REBUILD) {
  const say = (m: RebuildMessage) => process.stdout.write(`${JSON.stringify(m)}\n`);
  try {
    say({ result: rebuild(JSON.parse(process.env.LAYMAN_REBUILD) as RebuildRequest, (stage, done) => say({ stage, done })) });
  } catch (err) {
    say({ error: (err as Error).message });
  }
}
