import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { tmpdir } from 'os';
import { MANIFEST, StoreError, ensureInside, readManifest } from './store-files.js';
import { RENDER_FORMAT } from './render.js';
import * as fs from 'fs';
import { StoreBusyError, swapInto } from './generator.js';
import { REMOTE, T0, addTurn, makeDb, makeGenerator, seed, storeTree as tree } from './testing.js';

function garden() {
  const db = makeDb();
  seed(db, { id: 's-garden', name: 'Garden notes', turns: [['How often should I water tomatoes?', 'Two to three times a week.'], ['Mulch?', 'Straw.']] });
  seed(db, { id: 's-code', harness: 'claude-code', cwd: '/home/me/layman', turns: [['Fix the build', 'Done.']] });
  seed(db, { id: 's-quiet', turns: [] });
  seed(db, { id: 's-far', host: REMOTE, turns: [['Remote question', 'Remote answer']] });
  return db;
}

describe('Generate', () => {
  it('gives the same bytes twice, from nothing', async () => {
    const db = garden();
    const a = makeGenerator(db);
    const b = makeGenerator(db);
    const result = await a.generator.generate();
    await b.generator.generate();
    expect(tree(a.dir)).toEqual(tree(b.dir));
    expect(result).toEqual({ sessions: 2, written: Object.keys(tree(a.dir)).length, removed: 0, unchanged: 0 });
    expect(Object.keys(tree(a.dir))).toEqual([
      '.silica/config.yaml',
      'index.md',
      'sessions/index.md',
      'sessions/s-code.md',
      'sessions/s-garden.md',
      'snapshots/s-code.json',
      'snapshots/s-garden.json',
      'turns/index.md',
      'turns/s-code/index.md',
      'turns/s-code/s-code-p0.md',
      'turns/s-garden/index.md',
      'turns/s-garden/s-garden-p0.md',
      'turns/s-garden/s-garden-p1.md',
    ]);
  });

  it('Generate, Remove, Generate gives the same bytes as the first', async () => {
    const { dir, generator } = makeGenerator(garden());
    await generator.generate();
    const first = tree(dir);
    expect(await generator.remove()).toEqual({ removed: true });
    expect(existsSync(dir)).toBe(false);
    await generator.generate();
    expect(tree(dir)).toEqual(first);
  });

  it('Generate over a store replaces it, leaving no temp folder beside it', async () => {
    const { root, dir, generator } = makeGenerator(garden());
    await generator.generate();
    await generator.generate();
    expect(readdirSync(join(root, 'silica')).sort()).toEqual(['silica.config.yaml', 'state', 'store']);
  });

  it('writes the deployment file beside the store, its path relative', async () => {
    const { root, generator } = makeGenerator(garden());
    await generator.generate();
    expect(readFileSync(join(root, 'silica', 'silica.config.yaml'), 'utf8')).toContain('- { id: layman, path: "store" }');
  });

  it('names the token variable only when it is set, and brings an existing store\'s file up to date at startup', async () => {
    const { root, generator, where } = makeGenerator(garden());
    const file = join(root, 'silica', 'silica.config.yaml');
    generator.refreshDeployment();
    expect(existsSync(file)).toBe(false); // no store, no file
    await generator.generate();
    expect(readFileSync(file, 'utf8')).toContain('server: { port: 8787 }\n');
    where.tokenEnv = 'LAYMAN_SILICA_TOKEN';
    generator.refreshDeployment();
    expect(readFileSync(file, 'utf8')).toContain('server: { port: 8787, tokens: [{ label: layman, env: LAYMAN_SILICA_TOKEN }] }\n');
    where.tokenEnv = undefined;
    generator.refreshDeployment();
    expect(readFileSync(file, 'utf8')).toContain('server: { port: 8787 }\n');
  });

  it('refreshes nothing for a folder that is not a Layman store, or one that overlaps Silica\'s', async () => {
    const { root, generator, where } = makeGenerator(garden());
    const file = join(root, 'silica', 'silica.config.yaml');
    mkdirSync(where.storeDir, { recursive: true });
    writeFileSync(join(where.storeDir, 'notes.md'), 'mine');
    generator.refreshDeployment();
    expect(existsSync(file)).toBe(false);
    where.storeDir = join(root, 'silica');
    generator.refreshDeployment();
    expect(existsSync(file)).toBe(false);
  });

  it('names a store outside the silica folder by its host path (Layman in Docker)', async () => {
    const { root, generator, where } = makeGenerator(garden());
    where.storeDir = join(root, 'elsewhere', 'kb');
    // The generator works on the real path (macOS's /var is /private/var).
    where.hostPath = (p) => p.replace(realpathSync(root), '/Users/me');
    await generator.generate();
    expect(readFileSync(join(root, 'silica', 'silica.config.yaml'), 'utf8')).toContain('- { id: layman, path: "/Users/me/elsewhere/kb" }');
  });

  it('records what it made in the manifest', async () => {
    const { dir, generator } = makeGenerator(garden());
    await generator.generate();
    const m = readManifest(dir)!;
    expect(m.settings).toEqual({ harnesses: {}, includeRemoteHosts: false });
    expect(Object.keys(m.sessions).sort()).toEqual(['s-code', 's-garden', 's-quiet']);
    expect(m.sessions['s-quiet'].turns).toEqual([]);
    expect(m.sessions['s-garden']).toMatchObject({ dir: 's-garden', events: 4, turns: [{ id: 's-garden-p0', file: 's-garden-p0' }, { id: 's-garden-p1' }] });
    expect(m.files).toBe(Object.keys(tree(dir)).length);
  });

  it('refuses a folder that holds something else, and leaves it alone', async () => {
    const { dir, generator } = makeGenerator(garden());
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.txt'), 'mine');
    await expect(generator.generate()).rejects.toThrow(/not a Layman knowledge store/);
    await expect(generator.update()).rejects.toThrow(/not a Layman knowledge store/);
    expect(readdirSync(dir)).toEqual(['notes.txt']);
    expect(generator.status()).toMatchObject({ exists: false, foreign: true });
  });

  it('takes an empty folder', async () => {
    const { dir, generator } = makeGenerator(garden());
    mkdirSync(dir, { recursive: true });
    await generator.generate();
    expect(existsSync(join(dir, MANIFEST))).toBe(true);
  });

  it('starts nothing while Remove runs', async () => {
    const { generator } = makeGenerator(garden());
    await generator.generate();
    const removing = generator.remove();
    expect(generator.busy).toBe(true);
    await expect(generator.generate()).rejects.toThrow('The store is being removed.');
    await removing;
    expect(generator.busy).toBe(false);
  });

  it('runs one operation at a time', async () => {
    const { generator } = makeGenerator(garden());
    const first = generator.generate();
    await expect(generator.update()).rejects.toBeInstanceOf(StoreBusyError);
    await expect(generator.remove()).rejects.toBeInstanceOf(StoreBusyError);
    await first;
    expect(generator.status().running).toBeNull();
  });

  it('reports progress per session', async () => {
    const { generator } = makeGenerator(garden());
    const seen: string[] = [];
    await generator.generate((p) => seen.push(`${p.op} ${p.done}/${p.total}`));
    expect(seen).toEqual(['generate 0/3', 'generate 1/3', 'generate 2/3', 'generate 3/3']);
  });
});

describe('Update', () => {
  it('with nothing changed writes nothing', async () => {
    const { dir, generator } = makeGenerator(garden());
    await generator.generate();
    const before = tree(dir);
    const result = await generator.update();
    expect(result).toEqual({ sessions: 2, written: 0, removed: 0, unchanged: Object.keys(before).length });
    expect(tree(dir)).toEqual(before);
  });

  it('a new turn changes exactly its session\'s files and the indexes that list it', async () => {
    const db = garden();
    const { dir, generator } = makeGenerator(db);
    await generator.generate();
    const before = tree(dir);
    expect(generator.status().behind).toBe(0);
    addTurn(db, 's-garden', 'pi', 2, 'Tomato cages?', 'Yes, early.');
    expect(generator.status().behind).toBe(1);
    const result = await generator.update();
    const after = tree(dir);
    const changed = Object.keys(after).filter((k) => before[k] !== after[k]).sort();
    expect(changed).toEqual([
      'sessions/index.md',
      'sessions/s-garden.md',
      'snapshots/s-garden.json',
      'turns/index.md',
      'turns/s-garden/index.md',
      'turns/s-garden/s-garden-p2.md',
    ]);
    expect(result).toMatchObject({ written: 6, removed: 0 });
    expect(generator.status().behind).toBe(0);
  });

  it('restores a file Silica corrected to its canonical bytes', async () => {
    const { dir, generator } = makeGenerator(garden());
    await generator.generate();
    const file = join(dir, 'sessions/s-garden.md');
    const canonical = readFileSync(file, 'utf8');
    writeFileSync(file, canonical.replace('turns: 2', 'turns: 2\nverified: [{ by: "process:silica", at: "2026-12-01T00:00:00Z" }]'));
    expect(await generator.update()).toMatchObject({ written: 1 });
    expect(readFileSync(file, 'utf8')).toBe(canonical);
  });

  it('removes a harness switched off, and puts it back when switched on', async () => {
    const { dir, generator, settings } = makeGenerator(garden());
    await generator.generate();
    const full = tree(dir);
    settings.harnesses = { 'claude-code': false };
    expect(generator.status().behind).toBe(1);
    const result = await generator.update();
    expect(result.removed).toBe(4);
    expect(Object.keys(tree(dir)).filter((k) => k.includes('s-code'))).toEqual([]);
    expect(existsSync(join(dir, 'turns/s-code'))).toBe(false);
    settings.harnesses = {};
    await generator.update();
    expect(tree(dir)).toEqual(full);
  });

  it('leaves another host\'s sessions out unless that switch is on', async () => {
    const { dir, generator, settings } = makeGenerator(garden());
    await generator.generate();
    expect(existsSync(join(dir, 'sessions/s-far.md'))).toBe(false);
    settings.includeRemoteHosts = true;
    await generator.update();
    expect(readFileSync(join(dir, 'sessions/s-far.md'), 'utf8')).toContain('tags: ["pi", "garden", "Odyssey"]');
    settings.includeRemoteHosts = false;
    await generator.update();
    expect(existsSync(join(dir, 'sessions/s-far.md'))).toBe(false);
  });

  it('removes a session that is gone', async () => {
    const db = garden();
    const { dir, generator } = makeGenerator(db);
    await generator.generate();
    db.prepare("DELETE FROM recorded_events WHERE session_id = 's-code'").run();
    db.prepare("DELETE FROM recorded_sessions WHERE session_id = 's-code'").run();
    expect(generator.status().behind).toBe(1);
    await generator.update();
    expect(Object.keys(tree(dir)).filter((k) => k.includes('s-code'))).toEqual([]);
    expect(readManifest(dir)!.sessions['s-code']).toBeUndefined();
  });

  it('with no store yet is Generate', async () => {
    const { dir, generator } = makeGenerator(garden());
    await generator.update();
    expect(readManifest(dir)).not.toBeNull();
  });
});

describe('behind', () => {
  it('counts a renamed session and a moved address base, which move no event', async () => {
    const db = garden();
    const { generator, where } = makeGenerator(db);
    await generator.generate();
    db.prepare("UPDATE recorded_sessions SET session_name = 'Vegetable notes' WHERE session_id = 's-garden'").run();
    expect(generator.status().behind).toBe(1);
    await generator.update();
    expect(generator.status().behind).toBe(0);
    where.baseUrl = 'https://layman.example';
    // Every session in scope, the one with no turn too.
    expect(generator.status().behind).toBe(3);
  });
  it('a store written by an older Layman is behind in every session until Update, which rewrites what differs once', async () => {
    const { dir, generator } = makeGenerator(garden());
    await generator.generate();
    expect(readManifest(dir)!.format).toBe(RENDER_FORMAT);
    const current = tree(dir);
    // The store as format 1 wrote it: no format in the manifest, no folder in the snapshots or session concepts.
    const m = readManifest(dir)!;
    delete m.format;
    writeFileSync(join(dir, MANIFEST), JSON.stringify(m, null, 1) + '\n');
    const old = Object.keys(current).filter((rel) => /^(snapshots|sessions)\/s-/.test(rel));
    for (const rel of old) writeFileSync(join(dir, rel), current[rel].replace(/^ *"?folder"?: .*\n/gm, '').replace(/^ *- \{ id: folder, .*\n/gm, ''));
    expect(generator.status()).toMatchObject({ behind: 3, outdated: true });

    const first = await generator.update();
    // Exactly the files format 1 wrote otherwise (the manifest is not counted).
    expect(first.written).toBe(old.length);
    expect(tree(dir)).toEqual(current);
    expect(generator.status()).toMatchObject({ behind: 0, outdated: false });
    expect((await generator.update()).written).toBe(0);
  });
});

describe('Remove', () => {
  it('refuses a folder with no manifest', async () => {
    const { dir, generator } = makeGenerator(garden());
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.txt'), 'mine');
    await expect(generator.remove()).rejects.toBeInstanceOf(StoreError);
    expect(readdirSync(dir)).toEqual(['notes.txt']);
  });

  it('with no folder removes nothing, and never touches the silica folder', async () => {
    const { root, generator } = makeGenerator(garden());
    await generator.generate();
    writeFileSync(join(root, 'silica', 'state', 'counters.json'), '{}');
    await generator.remove();
    expect(await generator.remove()).toEqual({ removed: false });
    expect(readdirSync(join(root, 'silica')).sort()).toEqual(['silica.config.yaml', 'state']);
    expect(readdirSync(join(root, 'silica', 'state'))).toEqual(['counters.json']);
  });
});

describe('the store folder', () => {
  it('refuses the silica folder itself, a folder holding it, and one inside Silica\'s state', async () => {
    const { root, generator, where } = makeGenerator(garden());
    await generator.generate();
    mkdirSync(join(root, 'silica', 'state', 'db'), { recursive: true });
    for (const dir of [join(root, 'silica'), root, join(root, 'silica', 'state', 'store')]) {
      where.storeDir = dir;
      await expect(generator.generate()).rejects.toThrow(/overlaps Layman's Silica folder/);
      await expect(generator.update()).rejects.toThrow(/overlaps/);
      await expect(generator.remove()).rejects.toThrow(/overlaps/);
      expect(generator.status()).toMatchObject({ exists: false, foreign: true });
    }
    expect(existsSync(join(root, 'silica', 'state', 'db'))).toBe(true);
  });

  it('works on a linked store where it is, keeping the link', async () => {
    const { root, generator, where } = makeGenerator(garden());
    const target = mkdtempSync(join(tmpdir(), 'layman-target-'));
    mkdirSync(join(root, 'silica'), { recursive: true });
    symlinkSync(target, join(root, 'silica', 'store'));
    await generator.generate();
    await generator.generate();
    expect(fs.lstatSync(where.storeDir).isSymbolicLink()).toBe(true);
    expect(existsSync(join(target, MANIFEST))).toBe(true);
    expect(await generator.remove()).toEqual({ removed: true });
    expect(existsSync(target)).toBe(false);
  });

  it('puts the old store back when the new one cannot be moved into place', () => {
    const root = mkdtempSync(join(tmpdir(), 'layman-swap-'));
    const dir = join(root, 'store');
    const temp = join(root, '.store.generating-x');
    mkdirSync(dir);
    writeFileSync(join(dir, 'old.md'), 'old');
    mkdirSync(temp);
    writeFileSync(join(temp, 'new.md'), 'new');
    const failing = (from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === temp) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      fs.renameSync(from, to);
    };
    expect(() => swapInto(temp, dir, 'store', failing)).toThrow('EBUSY');
    expect(readdirSync(dir)).toEqual(['old.md']);
    expect(existsSync(`${temp}-old`)).toBe(false);
  });
});

describe('status', () => {
  it('says what the store holds without reading a session', async () => {
    const { dir, generator } = makeGenerator(garden());
    expect(generator.status()).toMatchObject({ dir, exists: false, foreign: false, sessions: 0, behind: 0, generatedAt: null });
    await generator.generate();
    const s = generator.status();
    expect(s).toMatchObject({ exists: true, sessions: 2, turns: 3, files: 13, behind: 0, running: null });
    expect(s.bytes).toBeGreaterThan(0);
    expect(s.generatedAt).toBe(s.updatedAt);
  });
});

describe('ensureInside', () => {
  const root = mkdtempSync(join(tmpdir(), 'layman-inside-'));

  it('takes a path under the root', () => {
    expect(ensureInside(root, 'turns/s/p.md')).toBe(join(root, 'turns/s/p.md'));
  });

  it('refuses .., an absolute path and the root itself', () => {
    expect(() => ensureInside(root, '../x')).toThrow(StoreError);
    expect(() => ensureInside(root, 'turns/../../x')).toThrow(StoreError);
    expect(() => ensureInside(root, '/etc/passwd')).toThrow(StoreError);
    expect(() => ensureInside(root, '.')).toThrow(StoreError);
  });

  it('refuses a path through a link that leads out', () => {
    const outside = mkdtempSync(join(tmpdir(), 'layman-outside-'));
    symlinkSync(outside, join(root, 'out'));
    expect(() => ensureInside(root, 'out/x.md')).toThrow(StoreError);
  });
});

describe('notes in the store', () => {
  const beta = { id: 'n-beta', text: 'Beta was retired in March.', updatedAt: T0, queryId: 'q-1' };
  const alpha = { id: 'n-alpha', text: 'Alpha runs the build.', updatedAt: T0, queryId: null };
  const notesIn = (dir: string) => Object.keys(tree(dir)).filter((p) => p.startsWith('notes/'));

  it('Generate writes every note, and Generate twice gives the same bytes', async () => {
    const db = garden();
    const a = makeGenerator(db);
    const b = makeGenerator(db);
    a.where.notes = b.where.notes = [beta, alpha];
    await a.generator.generate();
    await b.generator.generate();
    expect(tree(a.dir)).toEqual(tree(b.dir));
    expect(notesIn(a.dir)).toEqual(['notes/index.md', 'notes/n-alpha.md', 'notes/n-beta.md']);
    expect(tree(a.dir)['index.md']).toContain('* [Notes](notes/)');
    expect(Object.keys(readManifest(a.dir)!.notes!).sort()).toEqual(['n-alpha', 'n-beta']);
    expect(a.generator.status()).toMatchObject({ notes: 2, notesBehind: 0 });
  });

  it('a store without notes is what it was before notes existed', async () => {
    const g = makeGenerator(garden());
    await g.generator.generate();
    expect(notesIn(g.dir)).toEqual([]);
    expect(tree(g.dir)['index.md']).not.toContain('Notes');
    expect(readManifest(g.dir)).not.toHaveProperty('notes');
  });

  it('counts notes added, changed, deleted or given a new length as behind, and Update writes them', async () => {
    const g = makeGenerator(garden());
    g.where.notes = [beta];
    await g.generator.generate();
    g.where.notes = [{ ...beta, text: 'Beta was retired in April.', updatedAt: T0 + 1000 }, alpha];
    expect(g.generator.status()).toMatchObject({ notesBehind: 2, behind: 0 });
    let r = await g.generator.update();
    expect(r.written).toBe(3);
    expect(tree(g.dir)['notes/n-beta.md']).toContain('Beta was retired in April.');
    expect(g.generator.status().notesBehind).toBe(0);
    g.where.noteDays = 30;
    expect(g.generator.status().notesBehind).toBe(2);
    await g.generator.update();
    g.where.notes = [];
    expect(g.generator.status().notesBehind).toBe(2);
    r = await g.generator.update();
    expect(r.removed).toBe(3);
    expect(notesIn(g.dir)).toEqual([]);
    expect(tree(g.dir)['index.md']).not.toContain('Notes');
    expect(readManifest(g.dir)).not.toHaveProperty('notes');
  });

  it('counts a note whose file would change without a save as behind: a new address base, its conversation deleted', async () => {
    const g = makeGenerator(garden());
    g.where.notes = [beta];
    await g.generator.generate();
    g.where.baseUrl = 'http://layman.example:9999';
    expect(g.generator.status().notesBehind).toBe(1);
    await g.generator.update();
    expect(g.generator.status().notesBehind).toBe(0);
    // Deleting its question unlinks the note without moving its save time.
    g.where.notes = [{ ...beta, queryId: null }];
    expect(g.generator.status().notesBehind).toBe(1);
  });

  it('Remove then Generate writes the notes again: the database holds them', async () => {
    const g = makeGenerator(garden());
    g.where.notes = [beta];
    await g.generator.generate();
    const before = tree(g.dir);
    await g.generator.remove();
    expect(existsSync(g.dir)).toBe(false);
    await g.generator.generate();
    expect(tree(g.dir)).toEqual(before);
  });
});
