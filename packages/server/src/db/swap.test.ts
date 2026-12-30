import BetterSqlite3 from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finishPendingSwap, lastSwap, restoreBackup, startEmpty, swapUnfinished, undoSwap, undoable } from './swap.js';

vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>();
  return { ...real, renameSync: vi.fn(real.renameSync) };
});

let dir: string;
let dbPath: string;
const AT = Date.UTC(2026, 0, 2, 3, 4, 5);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'layman-swap-'));
  dbPath = join(dir, 'layman.db');
});
afterEach(() => {
  vi.mocked(fs.renameSync).mockReset().mockImplementation(realRename);
  rmSync(dir, { recursive: true, force: true });
});
const realRename = (await vi.importActual<typeof import('fs')>('fs')).renameSync;

const write = (path: string, text: string) => writeFileSync(path, text);
const read = (path: string) => readFileSync(path, 'utf-8');
const backups = () => readdirSync(join(dir, 'backups')).sort();
/** Every database file and what it holds, wherever it is: nothing may ever be lost. */
const contents = () => {
  const all = [dir, join(dir, 'backups')].filter(existsSync)
    .flatMap((d) => readdirSync(d).filter((f) => f.includes('.db') && !f.endsWith('.json')).map((f) => read(join(d, f))));
  return all.filter((t) => t !== '').sort();
};

describe('startEmpty and undoSwap', () => {
  it('moves the database and its journal away together, and back', () => {
    write(dbPath, 'old');
    write(`${dbPath}-journal`, 'old journal');
    write(join(dir, 'db-health.json'), '{}');
    const first = startEmpty(dbPath, AT);
    expect(first).toMatchObject({ op: 'start-empty', at: AT, file: 'layman-20260102T030405Z-damaged.db' });
    expect(read(dbPath)).toBe('');
    expect(existsSync(`${dbPath}-journal`)).toBe(false);
    expect(existsSync(join(dir, 'db-health.json')), 'the check of the other file').toBe(false);
    expect(backups()).toEqual([first.file, `${first.file}-journal`]);

    write(dbPath, 'new');
    write(join(dir, 'db-health.json'), '{}');
    const back = undoSwap(dbPath, { counts: { sessions: 2, events: 9 } }, AT + 1000);
    expect(read(dbPath)).toBe('old');
    expect(read(`${dbPath}-journal`)).toBe('old journal');
    expect(existsSync(join(dir, 'db-health.json'))).toBe(false);
    expect(read(join(dir, 'backups', back.file))).toBe('new');
    expect(lastSwap(dbPath)).toMatchObject({ op: 'undo', counts: { sessions: 2, events: 9 } });
    expect(undoable(dbPath)).toBeNull();
    expect(() => undoSwap(dbPath, { counts: null })).toThrow('nothing to undo');
  });

  it('leaves a real empty database, and offers no Undo once the old file is gone', () => {
    write(dbPath, 'old');
    const { file } = startEmpty(dbPath, AT);
    const db = new BetterSqlite3(dbPath);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    db.close();
    expect(undoable(dbPath)?.file).toBe(file);
    rmSync(join(dir, 'backups', file));
    expect(undoable(dbPath)).toBeNull();
  });

  it('never reuses a name', () => {
    write(dbPath, 'one');
    startEmpty(dbPath, AT);
    write(dbPath, 'two');
    expect(startEmpty(dbPath, AT).file).toBe('layman-20260102T030405Z-damaged-2.db');
    expect(contents()).toEqual(['one', 'two']);
  });

  it('keeps a transaction that a crash cut short undone', () => {
    // Killed after half-written rows reached the file: only the journal can take them back.
    const child = `const B=require('better-sqlite3');const db=new B(process.argv[1]);db.pragma('cache_size=5');
      db.exec('create table t(id integer primary key,a)');const i=db.prepare('insert into t(a) values (?)');
      db.transaction(()=>{for(let k=0;k<3000;k++)i.run('x'.repeat(200))})();
      db.exec("begin;update t set a = a || 'y'");process.kill(process.pid,'SIGKILL')`;
    expect(() => execFileSync(process.execPath, ['-e', child, dbPath], { stdio: 'pipe' })).toThrow();
    const { file } = startEmpty(dbPath, AT);
    const db = new BetterSqlite3(join(dir, 'backups', file));
    expect(db.prepare("select count(*) as n from t where a like '%y'").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe('a swap cut short', () => {
  /** Run `swap` once per file-system step, killing it there, and hand each leftover to `check`. */
  function atEveryStep(prepare: () => void, swap: () => void, check: (step: number) => void): number {
    prepare();
    const start = mkdtempSync(join(tmpdir(), 'layman-swap-start-'));
    cpSync(dir, start, { recursive: true });
    let step = 1;
    for (; ; step++) {
      let n = 0;
      // A crash, unlike an error, stops everything after it: the revert must not run either.
      vi.mocked(fs.renameSync).mockImplementation((from, to) => {
        if (++n >= step) throw new Error('killed');
        realRename(from, to);
      });
      let died = false;
      try { swap(); } catch { died = true; }
      vi.mocked(fs.renameSync).mockImplementation(realRename);
      if (!died) break;
      check(step);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      cpSync(start, dir, { recursive: true });
    }
    rmSync(start, { recursive: true, force: true });
    return step - 1;
  }

  it('is finished at the next start, wherever it stopped', () => {
    const steps = atEveryStep(
      () => { write(dbPath, 'old'); write(`${dbPath}-journal`, 'old journal'); },
      () => startEmpty(dbPath, AT),
      () => {
        const begun = swapUnfinished(dbPath);
        expect(contents()).toEqual(['old', 'old journal']);
        expect(finishPendingSwap(dbPath)).toBe(begun ? 'start-empty' : null);
        expect(read(dbPath)).toBe(begun ? '' : 'old');
        expect(existsSync(`${dbPath}-journal`)).toBe(!begun);
        expect(contents()).toEqual(['old', 'old journal']);
        expect(finishPendingSwap(dbPath)).toBeNull();
      },
    );
    expect(steps).toBeGreaterThanOrEqual(5);
  });

  it('never gives one database the other\'s journal', () => {
    const steps = atEveryStep(
      () => {
        write(dbPath, 'old'); write(`${dbPath}-journal`, 'old journal');
        startEmpty(dbPath, AT);
        write(dbPath, 'new');
      },
      () => undoSwap(dbPath, { counts: null }, AT + 1000),
      () => {
        const begun = swapUnfinished(dbPath);
        finishPendingSwap(dbPath);
        expect(read(dbPath)).toBe(begun ? 'old' : 'new');
        expect(existsSync(`${dbPath}-journal`)).toBe(begun);
        expect(contents()).toEqual(['new', 'old', 'old journal']);
        if (begun) expect(existsSync(join(dir, 'backups', `${lastSwap(dbPath)!.file}-journal`))).toBe(false);
      },
    );
    expect(steps).toBeGreaterThanOrEqual(6);
  });

  it('finishes a restore, and Undo brings back what it replaced', () => {
    const copy = 'layman-20260101T000000Z-restoring.db';
    const steps = atEveryStep(
      () => {
        write(dbPath, 'old'); write(`${dbPath}-journal`, 'old journal');
        mkdirSync(join(dir, 'backups'), { recursive: true });
        write(join(dir, 'backups', copy), 'backup');
      },
      () => restoreBackup(dbPath, copy, { counts: null }, AT),
      () => {
        const begun = swapUnfinished(dbPath);
        expect(finishPendingSwap(dbPath)).toBe(begun ? 'restore' : null);
        expect(read(dbPath)).toBe(begun ? 'backup' : 'old');
        expect(existsSync(`${dbPath}-journal`)).toBe(!begun);
        expect(contents()).toEqual(['backup', 'old', 'old journal']);
        if (!begun) return;
        undoSwap(dbPath, { counts: null }, AT + 1000);
        expect(read(dbPath)).toBe('old');
        expect(read(`${dbPath}-journal`)).toBe('old journal');
      },
    );
    expect(steps).toBeGreaterThanOrEqual(6);
  });

  it('puts everything back when a step fails', () => {
    const prepare = () => {
      write(dbPath, 'old'); write(`${dbPath}-journal`, 'old journal');
      startEmpty(dbPath, AT);
      write(dbPath, 'new'); write(`${dbPath}-journal`, 'new journal');
    };
    prepare();
    for (let step = 2; step <= 8; step++) {
      let n = 0;
      vi.mocked(fs.renameSync).mockImplementation((from, to) => {
        if (++n === step) throw new Error('EACCES');
        realRename(from, to);
      });
      let failed = false;
      try { undoSwap(dbPath, { counts: null }, AT + 1000); } catch { failed = true; }
      if (!failed) break;
      expect(read(dbPath), `step ${step}`).toBe('new');
      expect(read(`${dbPath}-journal`), `step ${step}`).toBe('new journal');
      expect(swapUnfinished(dbPath)).toBe(false);
      expect(undoable(dbPath)).not.toBeNull();
    }
  });

  it('finishes a swap whose record lost its time, and drops counts that are no numbers', () => {
    write(dbPath, 'old');
    write(join(dir, 'db-recovery.json'), JSON.stringify({
      v: 1, last: null, pending: { op: 'start-empty', phase: 'aside', aside: 'layman-a.db', incoming: null, counts: {} },
    }));
    mkdirSync(join(dir, 'backups'));
    expect(finishPendingSwap(dbPath)).toBe('start-empty');
    expect(undoable(dbPath)).toMatchObject({ file: 'layman-a.db', counts: null });
  });

  it('ignores a state file that names paths, or cannot be read', () => {
    write(dbPath, 'old');
    const pending = { op: 'undo', at: 1, phase: 'incoming', aside: 'layman-a.db', incoming: '../../evil.db', counts: null };
    write(join(dir, 'db-recovery.json'), JSON.stringify({ v: 1, pending, last: { op: 'start-empty', at: 1, file: '../x.db', counts: null } }));
    expect(finishPendingSwap(dbPath)).toBeNull();
    expect(undoable(dbPath)).toBeNull();
    write(join(dir, 'db-recovery.json'), '{');
    expect(finishPendingSwap(dbPath)).toBeNull();
    expect(read(dbPath)).toBe('old');
  });
});
