import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'fs';
import { dirname, join } from 'path';
import { backupsDirOf, backupStamp, resetHealth } from './health.js';

/**
 * Putting another file in the database's place, and putting the old one back.
 *
 * Every step is a rename inside the data directory, so nothing is copied and nothing is deleted. What
 * is being done is written to `db-recovery.json` first, so a swap that was cut short is finished at
 * the next start (`finishPendingSwap`), before anything opens the database.
 *
 * A database is its file **and its journal**: SQLite rolls a half-written transaction back from
 * `layman.db-journal` when it opens the pair. Kept without it, the half-written rows read as real
 * data and `integrity_check` still says ok; left behind, it lies beside a file it does not belong to.
 */

/** The main file first; the others exist only after a crash (or from a time when WAL was in use). */
export const PARTS = ['', '-journal', '-wal', '-shm'] as const;

export type SwapOp = 'start-empty' | 'restore' | 'rebuild' | 'undo';

/** What the database moved away is called, by what took its place. */
const ASIDE: Record<SwapOp, string> = { 'start-empty': 'damaged', restore: 'before-restore', rebuild: 'damaged', undo: 'before-undo' };

/** What is known of the database being moved away. */
export interface Outgoing {
  counts: RecordedCounts | null;
  /** It could not be opened: it is named so, or it would be offered as one to restore. */
  damaged?: boolean;
  /** Changes recorded while a rebuild was made that could not be read any more. */
  missed?: Lost | null;
}

/** Records that could not be read. */
export interface Lost {
  rows: number;
  /** Nothing readable lists what was there, so there may be more. */
  atLeast: boolean;
}

const validMissed = (m: Lost | null | undefined): Lost | null =>
  (typeof m?.rows === 'number' && typeof m.atLeast === 'boolean' && (m.rows > 0 || m.atLeast) ? { rows: m.rows, atLeast: m.atLeast } : null);

interface PendingSwap {
  op: SwapOp;
  at: number;
  /**
   * `aside`: whatever is at the database's path is the old database, on its way to `aside`.
   * `incoming`: all of it is there, so whatever is at the database's path is the new one's.
   * The files alone cannot say which of the two a journal belongs to.
   */
  phase: 'aside' | 'incoming';
  /** Names in `backups/`. */
  aside: string;
  /** Null to start empty. */
  incoming: string | null;
  counts: RecordedCounts | null;
  missed?: Lost | null;
}

export interface RecordedCounts { sessions: number; events: number }

/** Counts read from a file that may have been edited: null unless they are both there. */
export const validCounts = (c: RecordedCounts | null | undefined): RecordedCounts | null =>
  (typeof c?.sessions === 'number' && typeof c.events === 'number' ? c : null);

export interface LastSwap {
  op: SwapOp;
  at: number;
  /** The database that was moved away, by its name in `backups/`. */
  file: string;
  /** What that database held, when it could be read. */
  counts: RecordedCounts | null;
  /** After a rebuild, when something is missing from what was recorded meanwhile. */
  missed?: Lost | null;
}

interface SwapState {
  v: 1;
  pending: PendingSwap | null;
  last: LastSwap | null;
}

const NONE: SwapState = { v: 1, pending: null, last: null };
const FILE_NAME = /^layman-[\w-]+\.db$/;

const statePathOf = (dbPath: string) => join(dirname(dbPath), 'db-recovery.json');

function loadState(dbPath: string): SwapState {
  let kept: Partial<SwapState>;
  try {
    kept = JSON.parse(readFileSync(statePathOf(dbPath), 'utf-8')) as Partial<SwapState>;
  } catch {
    return NONE;
  }
  // Names, never paths: a file that was edited must not make a swap move something elsewhere.
  const named = (name: unknown): name is string => typeof name === 'string' && FILE_NAME.test(name);
  const isOp = (op: unknown) => typeof op === 'string' && Object.hasOwn(ASIDE, op);
  const p = kept?.pending;
  const l = kept?.last;
  return {
    v: 1,
    pending: p && isOp(p.op) && (p.phase === 'aside' || p.phase === 'incoming') && named(p.aside)
      && (p.incoming === null || named(p.incoming))
      // The time only dates the swap: without it the files must still be put in place.
      ? { ...p, at: typeof p.at === 'number' ? p.at : Date.now(), counts: validCounts(p.counts), missed: validMissed(p.missed) } : null,
    last: l && isOp(l.op) && named(l.file) && typeof l.at === 'number' ? { ...l, counts: validCounts(l.counts), missed: validMissed(l.missed) } : null,
  };
}

function saveState(dbPath: string, state: SwapState): void {
  const path = statePathOf(dbPath);
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, JSON.stringify(state, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** Move every part of a database that exists. Never onto a file: that would delete it. */
function move(from: string, to: string): void {
  for (const part of PARTS) {
    if (!existsSync(from + part)) continue;
    if (existsSync(to + part)) throw new Error(`${to + part} is in the way`);
    renameSync(from + part, to + part);
  }
}

/** Carry a pending swap to its end. Each step can be repeated, so it can be cut short anywhere. */
function finish(dbPath: string, state: SwapState): void {
  let p = state.pending;
  if (!p) return;
  const dir = backupsDirOf(dbPath);
  if (p.phase === 'aside') {
    move(dbPath, join(dir, p.aside));
    p = { ...p, phase: 'incoming' };
    saveState(dbPath, { ...state, pending: p });
  }
  if (p.incoming !== null) move(join(dir, p.incoming), dbPath);
  // An empty file is an empty database. With no file, a crash before it is opened would make the
  // next start copy an old ~/.claude/layman.db into place (`migrateLegacyData`).
  else closeSync(openSync(dbPath, 'a'));
  // The last check was of the other file.
  resetHealth(dbPath);
  saveState(dbPath, { v: 1, pending: null, last: { op: p.op, at: p.at, file: p.aside, counts: p.counts, missed: p.missed } });
}

/** Put everything back as it was before a swap that failed part way. */
function revert(dbPath: string, state: SwapState): void {
  let p = loadState(dbPath).pending;
  if (!p) return;
  const dir = backupsDirOf(dbPath);
  if (p.phase === 'incoming') {
    if (p.incoming !== null) move(dbPath, join(dir, p.incoming));
    else if (existsSync(dbPath) && statSync(dbPath).size === 0) rmSync(dbPath);
    // Before the old files return: in `incoming` they would be taken for the new database's.
    p = { ...p, phase: 'aside' };
    saveState(dbPath, { ...state, pending: p });
  }
  move(join(dir, p.aside), dbPath);
  saveState(dbPath, { ...state, pending: null });
}

function run(dbPath: string, state: SwapState): void {
  try {
    finish(dbPath, state);
  } catch (err) {
    try {
      revert(dbPath, state);
    } catch (again) {
      // The state file still names the swap: the next start tries again.
      throw new Error(`${(err as Error).message}, and it could not be put back: ${(again as Error).message}`);
    }
    throw err;
  }
}

/** A swap neither finished nor put back: the database may not be in its place, so nothing may open it. */
export const swapUnfinished = (dbPath: string): boolean => loadState(dbPath).pending !== null;

/** Finish a swap that a crash cut short. Called before anything opens, copies or migrates the database. */
export function finishPendingSwap(dbPath: string): SwapOp | null {
  const state = loadState(dbPath);
  if (!state.pending) return null;
  run(dbPath, state);
  return state.pending.op;
}

function begin(dbPath: string, op: SwapOp, now: number, { counts, damaged, missed = null }: Outgoing, incoming: string | null): LastSwap {
  const state = loadState(dbPath);
  if (state.pending) throw new Error('another change of the database is not finished');
  const dir = backupsDirOf(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `layman-${backupStamp(now)}-${damaged ? 'damaged' : ASIDE[op]}`;
  let aside = `${name}.db`;
  for (let n = 2; PARTS.some((part) => existsSync(join(dir, aside + part))); n++) aside = `${name}-${n}.db`;
  const next: SwapState = { ...state, pending: { op, at: now, phase: 'aside', aside, incoming, counts, missed } };
  saveState(dbPath, next);
  run(dbPath, next);
  return loadState(dbPath).last!;
}

/** Keep the database in `backups/` and leave an empty one in its place. The database must be closed. */
export function startEmpty(dbPath: string, now = Date.now()): LastSwap {
  return begin(dbPath, 'start-empty', now, { counts: null }, null);
}

/**
 * Put a backup in the database's place, keeping the database in `backups/`. Must be closed.
 * @param copy the name of a copy to use up (`prepareRestore`), so that the backup itself stays.
 */
export function restoreBackup(dbPath: string, copy: string, outgoing: Outgoing, now = Date.now()): LastSwap {
  if (!FILE_NAME.test(copy) || !existsSync(join(backupsDirOf(dbPath), copy))) throw new Error('the backup is not there');
  return begin(dbPath, 'restore', now, outgoing, copy);
}

/** Put a rebuilt file (`rebuild.ts`) in the damaged database's place, keeping that in `backups/`. Must be closed. */
export function useRebuilt(dbPath: string, file: string, outgoing: Outgoing, now = Date.now()): LastSwap {
  if (!FILE_NAME.test(file) || !existsSync(join(backupsDirOf(dbPath), file))) throw new Error('the rebuilt database is not there');
  return begin(dbPath, 'rebuild', now, { ...outgoing, damaged: true }, file);
}

/** Put back the database that `startEmpty`, `restoreBackup` or `useRebuilt` moved away, keeping the one used since. Must be closed. */
export function undoSwap(dbPath: string, outgoing: Outgoing, now = Date.now()): LastSwap {
  const undo = undoable(dbPath);
  if (!undo) throw new Error('there is nothing to undo');
  return begin(dbPath, 'undo', now, outgoing, undo.file);
}

export function lastSwap(dbPath: string): LastSwap | null {
  return loadState(dbPath).last;
}

/** The database an Undo would put back, while its file is still there. */
export function undoable(dbPath: string): LastSwap | null {
  const last = lastSwap(dbPath);
  return last && last.op !== 'undo' && existsSync(join(backupsDirOf(dbPath), last.file)) ? last : null;
}
