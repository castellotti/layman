import BetterSqlite3 from 'better-sqlite3';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { createServer as createHttpServer, request } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromOwnPage, type BackupsStatus, type DbRecoveryStatus } from './db/recovery-routes.js';
import { applyMigrations } from './db/database.js';
import { getConfig, loadConfig, setConfig } from './config/config.js';
import { startSupervised, type Supervised } from './supervisor.js';

// A test worker's homedir() ignores a stubbed HOME, and the watchers would read the real one.
const home = vi.hoisted(() => ({ dir: '/nonexistent' }));
vi.mock('os', async (original) => ({ ...await original<typeof import('os')>(), homedir: () => home.dir }));

let dir: string;
let dbPath: string;
let server: Supervised | null;
const onFatal = vi.fn();

const freePort = () => new Promise<number>((resolve) => {
  const s = createHttpServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'layman-supervisor-'));
  home.dir = dir;
  dbPath = join(dir, 'layman.db');
  vi.stubEnv('LAYMAN_DATA_DIR', dir);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const config = await loadConfig({ port: await freePort(), host: '127.0.0.1', open: false });
  setConfig({ ...config, sessionRecording: true, autoActivateClients: ['claude-code'] });
  server = null;
  onFatal.mockReset();
});
afterEach(async () => {
  await server?.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const start = async () => { server = await startSupervised({ version: '1.0.0', onFatal }); };
const url = (path: string) => `http://127.0.0.1:${server!.getPort()}${path}`;
const status = async () => (await fetch(url('/api/db/recovery'))).json() as Promise<DbRecoveryStatus>;
const post = (path: string, body = '{}', headers: Record<string, string> = {}) =>
  fetch(url(path), { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

/** Ask for a change and wait for the server that comes after it. */
const act = (action: string) => change(`/api/db/recovery/${action}`);
async function change(path: string): Promise<DbRecoveryStatus> {
  const res = await post(path);
  expect(res.status, await res.clone().text()).toBe(202);
  const { instance } = await res.json() as { instance: number };
  for (let i = 0; i < 200; i++) {
    const s = await status().catch(() => null);
    if (s && s.instance !== instance && !s.busy) return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no new server');
}

/** A database that opens, in place of whatever is there. */
function writeSound(): void {
  rmSync(dbPath, { force: true });
  const db = new BetterSqlite3(dbPath);
  applyMigrations(db);
  db.close();
}

/** A database whose schema page is garbage: nothing in it can be opened. */
function writeUnopenable(): Buffer {
  writeSound();
  const bytes = readFileSync(dbPath);
  bytes.fill(0xff, 100, 4096);
  writeFileSync(dbPath, bytes);
  return bytes;
}
const record = () => post('/hooks/UserPromptSubmit', JSON.stringify({
  session_id: 's1', cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: 'hello', transcript_path: join(dir, 'none.jsonl'),
}));

const listed = async () => (await fetch(url('/api/db/backups'))).json() as Promise<BackupsStatus>;
async function backUp(): Promise<string> {
  expect((await post('/api/db/backups')).status).toBe(202);
  return vi.waitFor(async () => {
    const { running, error, files } = await listed();
    expect({ running, error }).toEqual({ running: false, error: null });
    return files.find((f) => f.kind === 'manual')!.name;
  }, 5000);
}
const events = (path: string) => {
  const db = new BetterSqlite3(path, { readonly: true });
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM recorded_events').get() as { n: number }).n;
  } finally {
    db.close();
  }
};

interface Rebuild { state: string; error: string | null; result: { counts: { events: number }; lost: { events: { rows: number; atLeast: boolean } } } | null }
async function readDamaged(): Promise<Rebuild> {
  const res = await post('/api/db/rebuild');
  expect(res.status, await res.clone().text()).toBe(202);
  return vi.waitFor(async () => {
    const s = await (await fetch(url('/api/db/rebuild'))).json() as Rebuild;
    expect(s.state, s.error ?? '').not.toBe('running');
    return s;
  }, { timeout: 15_000, interval: 50 });
}
/** Events of a session on many pages, one of which is then lost. */
function writeDamagedLeaf(): void {
  const db = new BetterSqlite3(dbPath);
  applyMigrations(db);
  db.prepare("INSERT INTO sync_state (key, value) VALUES ('hostId', 'h'), ('journalId', 'old'), ('push_acked_seq', '400')").run();
  db.prepare("INSERT INTO recorded_sessions (session_id, started_at, last_seen) VALUES ('old', 1, 1)").run();
  const add = db.prepare("INSERT INTO recorded_events (id, session_id, type, timestamp, data_json) VALUES (?, 'old', 'user_prompt', 1, ?)");
  db.transaction(() => { for (let i = 0; i < 500; i++) add.run(`e${i}`, JSON.stringify({ prompt: 'x'.repeat(200) })); })();
  const page = db.prepare("SELECT pageno FROM dbstat WHERE name = 'recorded_events' AND pagetype = 'leaf' LIMIT 1 OFFSET 3").pluck().get() as number;
  db.close();
  const bytes = readFileSync(dbPath);
  bytes.fill(0, (page - 1) * 4096, page * 4096);
  writeFileSync(dbPath, bytes);
}

describe('rebuilding', () => {
  it('refuses while the database is sound', async () => {
    await start();
    expect((await post('/api/db/rebuild')).status).toBe(409);
    expect((await post('/api/db/rebuild/use')).status).toBe(409);
    expect((await post('/api/db/rebuild', '{}', { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('puts a rebuilt database in place, with what was recorded while it was on offer, and undoes that', async () => {
    writeDamagedLeaf();
    await start();
    expect((await (await fetch(url('/api/db/health'))).json() as { state: string }).state).toBe('damaged');
    const { state, result } = await readDamaged();
    expect(state).toBe('ready');
    const { rows } = result!.lost.events;
    expect(rows).toBeGreaterThan(0);
    expect(result!.counts.events + rows).toBe(500);
    await record();
    expect((await listed()).files).toEqual([]);

    expect(await change('/api/db/rebuild/use')).toMatchObject({ mode: 'running', actionError: null, last: { op: 'rebuild' } });
    expect(events(dbPath)).toBe(500 - rows + 1);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const kept = Object.fromEntries(db.prepare('SELECT key, value FROM sync_state').raw().all() as Array<[string, string]>);
    db.close();
    expect(kept.journalId, 'a journal of its own').toMatch(/^[0-9a-f-]{36}$/);
    expect(kept.push_acked_seq, 'sends everything again').toBeUndefined();
    expect((await (await fetch(url('/api/db/health'))).json() as { state: string }).state).toBe('ok');
    expect((await listed()).files.map((f) => [f.kind, f.undo, f.restorable])).toEqual([['damaged', true, false]]);
    expect(await (await fetch(url('/api/db/rebuild'))).json()).toMatchObject({ state: 'idle' });
    expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);

    expect(await act('undo')).toMatchObject({ mode: 'running', last: { op: 'undo' } });
    expect((await (await fetch(url('/api/db/health'))).json() as { state: string }).state).toBe('damaged');
    expect(onFatal).not.toHaveBeenCalled();
  }, 30_000);

  it('works from the recovery screen, where the database does not open at all', async () => {
    writeSound();
    await start();
    await record();
    await server!.stop();
    server = null;
    const bytes = readFileSync(dbPath);
    writeFileSync(dbPath, bytes.fill(0xff, 0, 4096));
    await start();
    expect((await status()).mode).toBe('recovery');
    expect(await readDamaged()).toMatchObject({ state: 'ready', result: { counts: { events: 1 }, lost: { events: { atLeast: true } } } });
    expect(await change('/api/db/rebuild/use')).toMatchObject({ mode: 'running', actionError: null, last: { op: 'rebuild' } });
    expect(events(dbPath)).toBe(1);
  }, 30_000);

  it('is dropped by a purge, whose text it still holds, and by a stop', async () => {
    writeDamagedLeaf();
    await start();
    await readDamaged();
    await post('/api/pii-purge/execute');
    expect(await (await fetch(url('/api/db/rebuild'))).json()).toMatchObject({ state: 'idle' });
    expect(readdirSync(join(dir, 'backups'))).toEqual([]);
    await readDamaged();
    await server!.stop();
    server = null;
    expect(readdirSync(join(dir, 'backups'))).toEqual([]);
  }, 40_000);
});

describe('backups', () => {
  it('restores one, keeps the database it replaced, and undoes that', async () => {
    await start();
    await record();
    await new Promise((r) => setTimeout(r, 1100)); // the name holds whole seconds
    const name = await backUp();
    expect((await listed()).files[0]).toMatchObject({ restorable: true, counts: { sessions: 1, events: 1 } });
    await new Promise((r) => setTimeout(r, 1100));
    await record();
    expect(await (await fetch(url(`/api/db/backups/${name}/since`))).json()).toEqual({ events: 1 });

    const restored = await change(`/api/db/backups/${name}/restore`);
    expect(restored).toMatchObject({ mode: 'running', actionError: null, last: { op: 'restore', counts: { events: 2 } } });
    expect(events(dbPath)).toBe(1);
    const { files } = await listed();
    expect(files.map((f) => [f.kind, f.undo])).toEqual([['before-restore', true], ['manual', false]]);

    expect(await act('undo')).toMatchObject({ mode: 'running', last: { op: 'undo', counts: { events: 1 } }, undo: null });
    expect(events(dbPath)).toBe(2);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('restores one from the recovery screen', async () => {
    await start();
    await record();
    const name = await backUp();
    await server!.stop();
    const damaged = readFileSync(dbPath).fill(0xff, 100, 4096);
    writeFileSync(dbPath, damaged);
    await start();
    // The first request may ride a connection to the server that stopped.
    await vi.waitFor(async () => expect(await status()).toMatchObject({ mode: 'recovery' }));
    expect((await listed()).files.map((f) => f.name)).toEqual([name]);
    expect((await post('/api/db/backups')).status, 'nothing sound to copy').toBe(503);
    const s = await change(`/api/db/backups/${name}/restore`);
    expect(s).toMatchObject({ mode: 'running', last: { op: 'restore', counts: null } });
    expect(events(dbPath)).toBe(1);
    expect(readFileSync(join(dir, 'backups', s.last!.file.split('/').pop()!)).equals(damaged)).toBe(true);
    expect((await listed()).files.map((f) => [f.kind, f.restorable, f.undo]), 'not one to restore').toEqual(
      expect.arrayContaining([['damaged', false, true], ['manual', true, false]]));
  });

  it('leaves a file that is locked, or was mended meanwhile, in its place', async () => {
    await start();
    const name = await backUp();
    await server!.stop();
    const sound = readFileSync(dbPath);
    writeFileSync(dbPath, Buffer.from(sound).fill(0xff, 100, 4096));
    await start();
    await vi.waitFor(async () => expect(await status()).toMatchObject({ mode: 'recovery', damaged: true }));
    writeFileSync(dbPath, sound);
    const other = new BetterSqlite3(dbPath);
    other.exec('BEGIN EXCLUSIVE');
    try {
      expect(await change(`/api/db/backups/${name}/restore`)).toMatchObject({ mode: 'recovery', damaged: false, last: null });
      expect((await post(`/api/db/backups/${name}/restore`)).status, 'known by now').toBe(409);
    } finally {
      other.close();
    }
    expect(readdirSync(join(dir, 'backups')), 'no copy left').toEqual([name]);
    expect((await act('retry')).mode).toBe('running');
  }, 30_000);

  it('gets a journal of its own, which other machines tell by its id, and Undo brings the old one back', async () => {
    await start();
    const sql = <T>(run: (db: BetterSqlite3.Database) => T): T => {
      const db = new BetterSqlite3(dbPath);
      try { return run(db); } finally { db.close(); }
    };
    const journal = () => sql((db) => db.prepare("SELECT value FROM sync_state WHERE key = 'journalId'").pluck().get());
    const first = journal();
    expect(first).toEqual(expect.any(String));
    const name = await backUp();
    sql((db) => db.exec("INSERT INTO sync_suppressions VALUES ('session', 'deleted-here', 1)"));
    await change(`/api/db/backups/${name}/restore`);
    expect(journal()).toEqual(expect.any(String));
    expect(journal()).not.toBe(first);
    expect(sql((db) => db.prepare('SELECT entity_id FROM sync_suppressions').pluck().all())).toEqual(['deleted-here']);
    await act('undo');
    expect(journal()).toBe(first);
  }, 30_000);

  it('keeps sync tokens as they are now: revoked stays revoked, and new ones work', async () => {
    await start();
    const peer = (sql: string) => {
      const db = new BetterSqlite3(dbPath);
      try { return db.prepare(sql).all() as unknown[]; } finally { db.close(); }
    };
    const seed = (hash: string) => {
      const db = new BetterSqlite3(dbPath);
      db.prepare('INSERT INTO sync_peers (token_hash, name, created_at, last_push_seq) VALUES (?, ?, 1, 7)').run(hash, hash);
      db.close();
    };
    for (const h of ['kept', 'revoked', 'removed']) seed(h);
    const name = await backUp();
    const db = new BetterSqlite3(dbPath);
    db.exec("UPDATE sync_peers SET revoked_at = 5 WHERE token_hash = 'revoked'; DELETE FROM sync_peers WHERE token_hash = 'removed'; UPDATE sync_peers SET last_push_seq = 99");
    db.close();
    seed('new');
    await change(`/api/db/backups/${name}/restore`);
    const now = "SELECT token_hash AS t, revoked_at IS NULL AS works, last_push_seq AS seq FROM sync_peers ORDER BY t";
    expect(peer(now)).toEqual([
      { t: 'kept', works: 1, seq: 7 }, { t: 'new', works: 1, seq: null }, { t: 'removed', works: 0, seq: 7 }, { t: 'revoked', works: 0, seq: 7 },
    ]);
    const later = new BetterSqlite3(dbPath);
    later.exec("UPDATE sync_peers SET revoked_at = 6 WHERE token_hash = 'kept'");
    later.close();
    await act('undo');
    expect(peer(now)).toContainEqual({ t: 'kept', works: 0, seq: 99 });
  }, 30_000);

  it('says why a backup was not restored, and goes on without a restart', async () => {
    await start();
    const name = await backUp();
    writeFileSync(join(dir, 'backups', name), 'no longer a database');
    const s = await change(`/api/db/backups/${name}/restore`);
    expect(s).toMatchObject({ mode: 'running', last: null });
    expect(s.actionError).toMatch(/damaged/);
    expect((await record()).status).toBe(200);
    expect((await listed()).files.map((f) => f.name), 'no copy left').toEqual([name]);
  });

  it('is changed only from its own page, and only by the names it lists', async () => {
    await start();
    const name = await backUp();
    const evil = { origin: 'https://evil.example' };
    expect((await post('/api/db/backups', '{}', evil)).status).toBe(403);
    expect((await post(`/api/db/backups/${name}/restore`, '{}', evil)).status).toBe(403);
    expect((await post('/api/pii-purge/execute', '{"deleteBackups":true}', evil)).status).toBe(403);
    const remove = (n: string, headers = {}) => fetch(url(`/api/db/backups/${n}`), { method: 'DELETE', headers }).then((r) => r.status);
    expect(await remove(name, evil)).toBe(403);
    expect(await remove(encodeURIComponent('../layman.db'))).toBe(404);
    expect((await post('/api/db/backups/layman-none.db/restore')).status).toBe(404);
    expect(existsSync(dbPath)).toBe(true);
    expect(await remove(name)).toBe(200);
    expect((await listed()).files).toEqual([]);
  });

  it('go with a purge only when asked, and a purge leaves nothing behind in the file', async () => {
    const secret = 'jane.doe.secret@example.com';
    setConfig({ ...getConfig(), piiFilter: false });
    await start();
    await post('/hooks/UserPromptSubmit', JSON.stringify({
      session_id: 's1', cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: `write to ${secret} ${'and more '.repeat(900)}`, transcript_path: join(dir, 'none.jsonl'),
    }));
    await backUp();
    expect(readFileSync(dbPath).includes(secret)).toBe(true);
    const purge = async (body: string) => (await post('/api/pii-purge/execute', body)).json();
    expect(await purge('{}')).toMatchObject({ deletedBackups: 0 });
    expect(readFileSync(dbPath).includes(secret), 'in the free space either').toBe(false);
    expect((await listed()).files).toHaveLength(1);
    expect(await purge('{"deleteBackups":true}')).toMatchObject({ deletedBackups: 1 });
    expect((await listed()).files).toEqual([]);
  });
});

describe('startSupervised', () => {
  it('runs the full server, which refuses to give up a database that opens', async () => {
    await start();
    expect(await status()).toMatchObject({ mode: 'running', undo: null, last: null, actionError: null });
    for (const action of ['start-empty', 'retry', 'undo']) expect((await post(`/api/db/recovery/${action}`)).status).toBe(409);
    expect((await post('/api/db/recovery/other')).status).toBe(404);
  });

  it.each([
    ['garbage inside', writeUnopenable],
    ['not a database at all', () => { writeFileSync(dbPath, Buffer.alloc(8192, 0x41)); }],
  ])('starts a recovery server instead of failing: %s', async (_name, damage) => {
    damage();
    const before = readFileSync(dbPath);
    await start();
    const s = await status();
    expect(s).toMatchObject({ mode: 'recovery', bytes: before.length, undo: null });
    expect(s.error).toBeTruthy();
    expect((await fetch(url('/api/health'))).status, 'containers wait for this').toBe(200);
    expect((await fetch(url('/api/sessions'))).status).toBe(503);
    expect(readFileSync(dbPath).equals(before), 'untouched').toBe(true);
  });

  it('answers every harness at once in recovery mode, whatever it sends, and counts it', async () => {
    writeUnopenable();
    await start();
    const big = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', out: 'x'.repeat(12 * 1024 * 1024) });
    const sent: Array<[string, string, string]> = [
      ['/hooks/PreToolUse', big, 'application/json'],
      ['/hooks/PermissionRequest', 'not json', 'application/json'],
      ['/hooks/cline/PreToolUse', '{}', 'text/plain'],
      ['/hooks/openwebui', '', 'application/json'],
      ['/hooks/StreamDelta', '{}', 'application/x-www-form-urlencoded'],
    ];
    for (const [path, body, type] of sent) {
      const res = await post(path, body, { 'content-type': type });
      expect(res.status, path).toBe(200);
      expect(await res.json(), path).toEqual({});
    }
    // A stream delta is no event.
    expect((await status()).missedHooks).toBe(sent.length - 1);
  });

  it('starts empty on the same address, and Undo brings the old file back whole', async () => {
    const damaged = writeUnopenable();
    await start();
    const port = server!.getPort();

    const empty = await act('start-empty');
    expect(empty).toMatchObject({ mode: 'running', actionError: null, last: { op: 'start-empty' } });
    expect(empty.undo?.bytes).toBe(damaged.length);
    expect(server!.getPort()).toBe(port);
    expect((await record()).status).toBe(200);

    const undone = await act('undo');
    expect(undone).toMatchObject({ mode: 'recovery', undo: null, last: { op: 'undo', counts: { sessions: 1, events: 1 } } });
    expect(readFileSync(dbPath).equals(damaged)).toBe(true);
    // What was recorded meanwhile is kept, and readable.
    const kept = readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('before-undo.db'));
    expect(kept).toHaveLength(1);
    const db = new BetterSqlite3(join(dir, 'backups', kept[0]), { readonly: true });
    expect(db.prepare('SELECT type FROM recorded_events').all()).toEqual([{ type: 'user_prompt' }]);
    db.close();

    expect((await act('start-empty')).mode).toBe('running');
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('tries the file again after the user mended it', async () => {
    writeUnopenable();
    await start();
    expect((await act('retry')).mode).toBe('recovery');
    writeSound();
    expect((await act('retry')).mode).toBe('running');
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  it('says why nothing changed when the file could not be moved', async () => {
    const damaged = writeUnopenable();
    writeFileSync(join(dir, 'backups'), 'a file where the folder belongs');
    await start();
    const s = await act('start-empty');
    expect(s.mode).toBe('recovery');
    expect(s.actionError).toMatch(/EEXIST|ENOTDIR/);
    expect(readFileSync(dbPath).equals(damaged)).toBe(true);
  });

  it('takes a change only from its own page', async () => {
    writeUnopenable();
    await start();
    const from = (origin: string) => post('/api/db/recovery/undo', '{}', { origin }).then((r) => r.status);
    expect(await from('https://evil.example')).toBe(403);
    expect(await from('null')).toBe(403);
    expect(await from(url(''))).toBe(409); // allowed, but there is nothing to undo
  });

  it('does not wait for a request that never ends', async () => {
    writeUnopenable();
    await start();
    const stuck = request(url('/hooks/PreToolUse'), { method: 'POST', headers: { 'content-length': 1000 } });
    stuck.on('error', () => {});
    stuck.write('{');
    await new Promise((r) => setTimeout(r, 100));
    const began = Date.now();
    expect((await act('start-empty')).mode).toBe('running');
    expect(Date.now() - began).toBeLessThan(4000);
    stuck.destroy();
  });

  it('keeps a file that can be opened again, even when asked to start empty', async () => {
    writeUnopenable();
    await start();
    writeSound();
    const s = await act('start-empty');
    expect(s).toMatchObject({ mode: 'running', last: null });
    expect(s.actionError).toMatch(/opened again/);
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('goes back to the recovery screen when the file is not damaged but cannot be opened', async () => {
    writeUnopenable();
    await start();
    chmodSync(dbPath, 0);
    for (const action of ['retry', 'start-empty']) {
      expect(await act(action), action).toMatchObject({ mode: 'recovery', damaged: false, last: null });
    }
    chmodSync(dbPath, 0o600);
    expect(await act('retry')).toMatchObject({ mode: 'recovery', damaged: true });
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('survives an Undo while a sync call and a new Vibe session are under way', async () => {
    writeUnopenable();
    const central = createHttpServer((_req, res) => { setTimeout(() => { res.statusCode = 500; res.end(); }, 700); });
    await new Promise<void>((r) => central.listen(0, '127.0.0.1', r));
    await start();
    const logs = join(dir, '.vibe', 'logs', 'session');
    mkdirSync(logs, { recursive: true });
    const config = getConfig();
    setConfig({ ...config, sync: {
      ...config.sync, role: 'remote', token: 't', centralUrl: `http://127.0.0.1:${(central.address() as AddressInfo).port}`,
    } });
    const thrown = vi.fn();
    process.on('uncaughtException', thrown);
    process.on('unhandledRejection', thrown);
    try {
      await act('start-empty');
      await new Promise((r) => setTimeout(r, 100));
      mkdirSync(join(logs, 'one'));
      writeFileSync(join(logs, 'one', 'meta.json'), JSON.stringify({ session_id: 'v1', start_time: new Date().toISOString() }));
      await new Promise((r) => setTimeout(r, 50));
      expect((await act('undo')).mode).toBe('recovery');
      await new Promise((r) => setTimeout(r, 2200));
      expect(thrown.mock.calls).toEqual([]);
    } finally {
      process.off('uncaughtException', thrown);
      process.off('unhandledRejection', thrown);
      central.close();
    }
  }, 15_000);

  it.each(['remote', 'standalone'] as const)('after a swap, does not read what central may hold from a transcript again: %s', async (role) => {
    writeSound();
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    // An Undo too: what was recorded in between is in the other file, and on central.
    writeFileSync(join(dir, 'db-recovery.json'), JSON.stringify({
      v: 1, pending: null, last: { op: 'undo', at: Date.now() - 30_000, file: 'layman-20260101T000000Z-before-undo.db', counts: null },
    }));
    const id = 'aaaaaaaa-0000-4000-8000-000000000000';
    const project = join(dir, '.pi', 'agent', 'sessions', '--work--');
    mkdirSync(project, { recursive: true });
    const prompt = (key: string, ago: number, parentId: string | null) => ({
      type: 'message', id: key, parentId, timestamp: at(ago), message: { role: 'user', content: [{ type: 'text', text: key }] },
    });
    writeFileSync(join(project, `2026-08-21T10-00-00_${id}.jsonl`), [
      { type: 'session', version: 3, id, timestamp: at(60_000), cwd: '/work' }, prompt('sent', 50_000, null), prompt('fresh', 5_000, 'sent'),
    ].map((l) => JSON.stringify(l) + '\n').join(''));
    const config = getConfig();
    setConfig({ ...config, historyImport: true, recordingRecovery: true, autoActivateClients: ['pi'], sync: { ...config.sync, role } });
    await start();
    const prompts = () => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      const rows = db.prepare("SELECT DISTINCT json_extract(data_json, '$.prompt') AS p FROM recorded_events WHERE type = 'user_prompt' ORDER BY p").all() as Array<{ p: string }>;
      db.close();
      return rows.map((r) => r.p);
    };
    await vi.waitFor(() => expect(prompts()).toContain('fresh'), 4000);
    await new Promise((r) => setTimeout(r, 300));
    expect(prompts()).toEqual(role === 'remote' ? ['fresh'] : ['fresh', 'sent']);
  }, 15_000);

  it('is not fooled by a site that points its own name here', () => {
    const config = { host: 'localhost', publicUrl: 'https://layman.example.com', hookUrl: undefined };
    const from = (origin: string, host: string) => fromOwnPage({ headers: { origin, host } }, config);
    expect(from('http://rebind.evil.example:8880', 'rebind.evil.example:8880')).toBe(false);
    expect(from('http://1.evil.example', '1.evil.example')).toBe(false);
    for (const host of ['localhost:8880', '192.168.1.5:8880', '[::1]:8880', 'mymac:8880', 'mymac.local:8880', 'layman.example.com:8880']) {
      expect(from(`http://${host}`, host), host).toBe(true);
    }
    expect(from('https://layman.example.com', 'internal:80')).toBe(true); // behind a proxy
  });

  it('stops without waiting for an agent that waits for approval', async () => {
    await start();
    const hook = post('/hooks/PermissionRequest', JSON.stringify({
      session_id: 's1', cwd: dir, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf /x' },
    }));
    await vi.waitFor(async () => {
      const { pendingCount } = await (await fetch(url('/api/status'))).json() as { pendingCount: number };
      expect(pendingCount).toBe(1);
    });
    const began = Date.now();
    await server!.stop();
    server = null;
    expect(Date.now() - began).toBeLessThan(3000);
    expect((await hook).status).toBe(200);
  });
});
