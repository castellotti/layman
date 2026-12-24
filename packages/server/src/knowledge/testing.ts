/** Test helpers: a recorded database and a generator over it, in a temp folder. Not used by the server. */
import BetterSqlite3 from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { applyMigrations, type Database } from '../db/database.js';
import { BookmarkStore } from '../db/bookmarks.js';
import { KnowledgeGenerator } from './generator.js';
import type { StoreSettings } from './source.js';
import type { StoreNote } from './render.js';
import { MANIFEST } from './store-files.js';

export const LOCAL = 'host-local';
export const REMOTE = 'host-remote';
export const T0 = Date.UTC(2026, 10, 2, 9, 0, 0);

export function makeDb(): Database {
  const db = new BetterSqlite3(':memory:');
  applyMigrations(db);
  db.prepare("INSERT INTO sync_state (key, value) VALUES ('hostId', ?)").run(LOCAL);
  db.prepare("INSERT INTO sync_hosts (host_id, name, kind, first_seen, last_seen) VALUES (?, 'This box', 'local', 1, 1)").run(LOCAL);
  db.prepare("INSERT INTO sync_hosts (host_id, name, kind, first_seen, last_seen) VALUES (?, 'Odyssey', 'remote', 1, 1)").run(REMOTE);
  return db;
}

export interface SeedSession {
  id: string;
  harness?: string;
  host?: string;
  name?: string;
  cwd?: string;
  /** Prompt and answer pairs, a minute apart. */
  turns: Array<[string, string]>;
}

export function seed(db: Database, s: SeedSession): void {
  const harness = s.harness ?? 'pi';
  db.prepare(
    'INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen, session_name, host_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(s.id, s.cwd ?? '/home/me/garden', harness, T0, T0 + s.turns.length * 60_000, s.name ?? null, s.host ?? LOCAL);
  s.turns.forEach(([prompt, answer], i) => addTurn(db, s.id, harness, i, prompt, answer));
}

/** Records one more prompt and answer for a session, and moves its `last_seen`. */
export function addTurn(db: Database, sessionId: string, harness: string, i: number, prompt: string, answer: string): void {
  const at = T0 + i * 60_000;
  const insert = db.prepare('INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(`${sessionId}-p${i}`, sessionId, 'user_prompt', at, harness, JSON.stringify({ prompt }));
  insert.run(`${sessionId}-r${i}`, sessionId, 'agent_response', at + 1000, harness, JSON.stringify({ prompt: answer }));
  db.prepare('UPDATE recorded_sessions SET last_seen = MAX(last_seen, ?) WHERE session_id = ?').run(at + 1000, sessionId);
}

export function makeGenerator(db: Database, settings: Partial<StoreSettings> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'layman-knowledge-'));
  const store = new BookmarkStore(db);
  const current: StoreSettings = { harnesses: {}, includeRemoteHosts: false, ...settings };
  /** What the generator reads per call, so a test can change the folder or the address base. */
  const where = {
    storeDir: join(root, 'silica', 'store'), baseUrl: 'http://layman.example:8880', hostPath: (p: string) => p, tokenEnv: undefined as string | undefined,
    /** The notes the generator renders, and their `noteDays`. */
    notes: [] as StoreNote[], noteDays: 365,
  };
  const generator = new KnowledgeGenerator({
    db,
    eventsFor: (id) => store.getEventsForSession(id),
    storeDir: () => where.storeDir,
    silicaDir: () => join(root, 'silica'),
    settings: () => current,
    baseUrl: () => where.baseUrl,
    hostPath: (p) => where.hostPath(p),
    tokenEnv: () => where.tokenEnv,
    notes: () => where.notes,
    noteDays: () => where.noteDays,
    now: () => T0 + 86_400_000,
  });
  return { root, dir: where.storeDir, generator, settings: current, where };
}

/** Every file under a folder, path → text, without the manifest (the one file that holds times). */
export function storeTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  delete out[MANIFEST];
  return out;
}
