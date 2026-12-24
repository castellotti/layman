import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { NoStoreError, StoreBusyError } from './generator.js';
import { PREPARE_LIMIT, behindInScope } from './prepare.js';
import { listSessions } from './source.js';
import { readManifest } from './store-files.js';
import { REMOTE, T0, addTurn, makeDb, makeGenerator, seed, storeTree } from './testing.js';

const ALL = { sessions: null, from: null, to: null };

function garden() {
  const db = makeDb();
  seed(db, { id: 's-garden', name: 'Garden notes', turns: [['How often should I water tomatoes?', 'Two to three times a week.']] });
  seed(db, { id: 's-code', harness: 'claude-code', turns: [['Fix the build', 'Done.']] });
  return db;
}

describe('prepare', () => {
  it('refuses without a store', async () => {
    const { generator } = makeGenerator(garden());
    await expect(generator.prepare(ALL)).rejects.toBeInstanceOf(NoStoreError);
  });

  it('changes nothing when the store is up to date', async () => {
    const { generator, dir } = makeGenerator(garden());
    await generator.generate();
    const before = storeTree(dir);
    const r = await generator.prepare(ALL);
    expect([r.refreshed, r.added, r.left]).toEqual([0, 0, 0]);
    expect(storeTree(dir)).toEqual(before);
  });

  it('refreshes no session of an older store for its format alone, and keeps the format, so Update is still asked for', async () => {
    const db = garden();
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    const m = readManifest(dir)!;
    delete m.format;
    writeFileSync(join(dir, '.layman/manifest.json'), JSON.stringify(m, null, 1) + '\n');
    const before = storeTree(dir);
    expect((await generator.prepare(ALL)).refreshed).toBe(0);
    expect(storeTree(dir)).toEqual(before);
    expect(generator.scopeInfo({ ...ALL, interim: false, tools: false })).toMatchObject({ behind: 0, outdated: true });

    addTurn(db, 's-garden', 'pi', 1, 'Mulch?', 'Straw.');
    expect((await generator.prepare(ALL)).refreshed).toBe(1);
    expect(readManifest(dir)!.format).toBeUndefined();
    expect(generator.status().outdated).toBe(true);
  });

  it('adds a new turn and rewrites the snapshot, but never an existing concept', async () => {
    const db = garden();
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    // A concept edited by hand (or left behind by the record): prepare must leave it for Silica to find.
    const edited = join(dir, 'turns/s-garden/s-garden-p0.md');
    writeFileSync(edited, readFileSync(edited, 'utf8').replace('Two to three', 'Four'));
    const session = join(dir, 'sessions/s-garden.md');
    const sessionBefore = readFileSync(session, 'utf8');
    addTurn(db, 's-garden', 'pi', 1, 'Mulch?', 'Straw.');

    const r = await generator.prepare(ALL);
    expect([r.refreshed, r.added, r.left]).toEqual([1, 1, 0]);
    expect(readFileSync(edited, 'utf8')).toContain('Four');
    expect(readFileSync(session, 'utf8')).toBe(sessionBefore);
    expect(readFileSync(join(dir, 'turns/s-garden/s-garden-p1.md'), 'utf8')).toContain('Straw.');
    expect(JSON.parse(readFileSync(join(dir, 'snapshots/s-garden.json'), 'utf8')).session.turns).toBe(2);
    expect(readFileSync(join(dir, 'turns/s-garden/index.md'), 'utf8')).toContain('s-garden-p1.md');
    const manifest = readManifest(dir)!;
    expect(manifest.sessions['s-garden'].turns.map((t) => t.id)).toEqual(['s-garden-p0', 's-garden-p1']);
    expect(r.manifest).toEqual(manifest);
    // Not behind any more, though the session concept is stale: that is Silica's to find.
    expect((await generator.prepare(ALL)).refreshed).toBe(0);
    // Update is what makes every file canonical again, the edited one included.
    await generator.update();
    expect(readFileSync(edited, 'utf8')).toContain('Two to three');
    expect(readFileSync(session, 'utf8')).not.toBe(sessionBefore);
  });

  it('lists a folder in the root index when its first concept arrives', async () => {
    const db = makeDb();
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    seed(db, { id: 's-new', turns: [['New question', 'New answer']] });
    await generator.prepare(ALL);
    const index = readFileSync(join(dir, 'index.md'), 'utf8');
    expect(index).toContain('* [Sessions](sessions/)');
    expect(index).toContain('* [Turns](turns/)');
  });

  it('leaves a session it refreshed behind in the status until Update, but not one new to the store', async () => {
    const db = garden();
    const { generator } = makeGenerator(db);
    await generator.generate();
    addTurn(db, 's-garden', 'pi', 1, 'Mulch?', 'Straw.');
    seed(db, { id: 's-new', turns: [['New question', 'New answer']] });
    expect(generator.status().behind).toBe(2);
    await generator.prepare(ALL);
    expect(generator.status().behind).toBe(1);
    await generator.update();
    expect(generator.status().behind).toBe(0);
  });

  it('keeps the settings the store was made with: a change takes effect at Update', async () => {
    const db = garden();
    const { generator, dir, settings } = makeGenerator(db, { harnesses: { 'claude-code': false } });
    await generator.generate();
    settings.harnesses['claude-code'] = true;
    seed(db, { id: 's-more', harness: 'claude-code', turns: [['More', 'Yes.']] });
    expect((await generator.prepare(ALL)).refreshed).toBe(0);
    expect(storeTree(dir)['sessions/s-more.md']).toBeUndefined();
  });

  it('keeps the manifest size in step with what it wrote', async () => {
    const db = garden();
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    seed(db, { id: 's-new', turns: [['New question', 'New answer']] });
    await generator.prepare(ALL);
    const fromPrepare = readManifest(dir)!;
    await generator.update();
    const fromUpdate = readManifest(dir)!;
    expect([fromPrepare.files, fromPrepare.bytes]).toEqual([fromUpdate.files, fromUpdate.bytes]);
  });

  it('adds a session new to the store, and only those in scope', async () => {
    const db = garden();
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    seed(db, { id: 's-new', turns: [['New question', 'New answer']] });
    addTurn(db, 's-code', 'claude-code', 1, 'And the tests?', 'Green.');
    const r = await generator.prepare({ sessions: ['s-new'], from: null, to: null });
    expect([r.refreshed, r.added]).toEqual([1, 1]);
    expect(storeTree(dir)['sessions/s-new.md']).toBeDefined();
    expect(storeTree(dir)['turns/s-code/s-code-p1.md']).toBeUndefined();
    expect(readFileSync(join(dir, 'sessions/index.md'), 'utf8')).toContain('s-new.md');
  });

  it('counts a chosen session the settings leave out, and does not add it', async () => {
    const db = garden();
    seed(db, { id: 's-far', host: REMOTE, turns: [['Remote', 'Answer']] });
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    const r = await generator.prepare({ sessions: ['s-far', 's-code'], from: null, to: null });
    expect([r.refreshed, r.excluded]).toEqual([0, 1]);
    expect(storeTree(dir)['sessions/s-far.md']).toBeUndefined();
  });

  it('reaches only the sessions active in a time range', () => {
    const db = garden();
    seed(db, { id: 's-new', turns: [['New question', 'New answer']] });
    const later = T0 + 10 * 86_400_000;
    db.prepare('UPDATE recorded_sessions SET started_at = ?, last_seen = ? WHERE session_id = ?').run(later, later, 's-new');
    db.prepare('UPDATE recorded_events SET timestamp = ? WHERE session_id = ?').run(later, 's-new');
    const manifest = { v: 1 as const, generatedAt: 0, updatedAt: 0, settings: { harnesses: {}, includeRemoteHosts: false }, baseUrl: '', files: 0, bytes: 0, sessions: {} };
    const settings = { harnesses: {}, includeRemoteHosts: false };
    const ids = (from: number | null, to: number | null) =>
      behindInScope(listSessions(db), manifest, settings, { sessions: null, from, to }).behind.map((s) => s.id).sort();
    expect(ids(null, null)).toEqual(['s-code', 's-garden', 's-new']);
    expect(ids(T0 + 86_400_000, null)).toEqual(['s-new']);
    expect(ids(null, T0 + 86_400_000)).toEqual(['s-code', 's-garden']);
  });

  it(`refreshes at most ${PREPARE_LIMIT} sessions, newest first, and says how many are left`, async () => {
    const db = garden();
    const { generator, dir } = makeGenerator(db);
    await generator.generate();
    for (let i = 0; i < PREPARE_LIMIT + 2; i++) {
      const id = `s-${String(i).padStart(3, '0')}`;
      seed(db, { id, turns: [[`Question ${i}`, 'Answer']] });
      db.prepare('UPDATE recorded_sessions SET last_seen = ? WHERE session_id = ?').run(T0 + 86_400_000 + i * 1000, id);
    }
    const r = await generator.prepare(ALL);
    expect([r.refreshed, r.left]).toEqual([PREPARE_LIMIT, 2]);
    // The two oldest are the ones left.
    expect(storeTree(dir)['sessions/s-000.md']).toBeUndefined();
    expect(storeTree(dir)['sessions/s-201.md']).toBeDefined();
  });

  it('is refused while Generate runs, and holds off Update while it runs', async () => {
    const db = garden();
    const { generator } = makeGenerator(db);
    await generator.generate();
    const generating = generator.generate();
    await expect(generator.prepare(ALL)).rejects.toBeInstanceOf(StoreBusyError);
    await generating;
    addTurn(db, 's-code', 'claude-code', 1, 'More', 'Yes.');
    const preparing = generator.prepare(ALL);
    // The prepare starts a microtask later; once it holds the store, Update is refused.
    await new Promise((r) => setImmediate(r));
    expect(generator.busy).toBe(true);
    await expect(generator.update()).rejects.toBeInstanceOf(StoreBusyError);
    await preparing;
    expect(generator.busy).toBe(false);
  });

  it('lets two queries take turns', async () => {
    const db = garden();
    const { generator } = makeGenerator(db);
    await generator.generate();
    addTurn(db, 's-code', 'claude-code', 1, 'More', 'Yes.');
    const [a, b] = await Promise.all([generator.prepare(ALL), generator.prepare(ALL)]);
    expect([a.refreshed, b.refreshed]).toEqual([1, 0]);
  });
});

describe('prepare: notes', () => {
  const note = { id: 'n-beta', text: 'Beta was retired in March.', updatedAt: T0, queryId: null };

  it('writes a note saved since, whatever the scope, and removes one deleted since', async () => {
    const g = makeGenerator(garden());
    await g.generator.generate();
    g.where.notes = [note];
    // A scope that holds no session still brings the notes up to date.
    const r = await g.generator.prepare({ sessions: ['no-such-session'], from: null, to: null });
    expect(r.refreshed).toBe(0);
    const tree = storeTree(g.dir);
    expect(tree['notes/n-beta.md']).toContain('Beta was retired in March.');
    expect(tree['index.md']).toContain('* [Notes](notes/)');
    expect(Object.keys(readManifest(g.dir)!.notes!)).toEqual(['n-beta']);
    expect(g.generator.status().notesBehind).toBe(0);

    g.where.notes = [{ ...note, text: 'Beta was retired in April.', updatedAt: T0 + 1 }];
    await g.generator.prepare(ALL);
    expect(storeTree(g.dir)['notes/n-beta.md']).toContain('April');

    const { files, bytes } = readManifest(g.dir)!;
    g.where.notes = [];
    await g.generator.prepare(ALL);
    const after = storeTree(g.dir);
    expect(Object.keys(after).filter((p) => p.startsWith('notes/'))).toEqual([]);
    expect(after['index.md']).not.toContain('Notes');
    const m = readManifest(g.dir)!;
    expect(m).not.toHaveProperty('notes');
    expect(m.files).toBe(files - 2);
    expect(m.bytes).toBeLessThan(bytes);
  });

  it('a new address base is brought up to date once, and the next question writes nothing', async () => {
    const g = makeGenerator(garden());
    g.where.notes = [{ ...note, queryId: 'q-1' }];
    await g.generator.generate();
    g.where.baseUrl = 'http://layman.example:9999';
    await g.generator.prepare(ALL);
    expect(storeTree(g.dir)['notes/n-beta.md']).toContain('http://layman.example:9999/k/q-1');
    expect(g.generator.status().notesBehind).toBe(0);
    const manifest = readFileSync(join(g.dir, '.layman/manifest.json'), 'utf8');
    await g.generator.prepare(ALL);
    expect(readFileSync(join(g.dir, '.layman/manifest.json'), 'utf8')).toBe(manifest);
  });

  it('a note unlinked from a deleted question is written again by the next question', async () => {
    const g = makeGenerator(garden());
    g.where.notes = [{ ...note, queryId: 'q-1' }];
    await g.generator.generate();
    g.where.notes = [note];
    await g.generator.prepare(ALL);
    const text = storeTree(g.dir)['notes/n-beta.md'];
    expect(text).toContain('query: null');
    expect(text).not.toContain('/k/q-1');
  });

  it('writes nothing when the notes are as the store holds them', async () => {
    const g = makeGenerator(garden());
    g.where.notes = [note];
    await g.generator.generate();
    const manifest = readFileSync(join(g.dir, '.layman/manifest.json'), 'utf8');
    await g.generator.prepare(ALL);
    expect(readFileSync(join(g.dir, '.layman/manifest.json'), 'utf8')).toBe(manifest);
  });
});
