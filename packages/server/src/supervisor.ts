import { existsSync } from 'fs';
import { join } from 'path';
import { getConfig } from './config/config.js';
import { laymanDbPath } from './config/paths.js';
import { discardRestoreCopy, kindOf, prepareRestore } from './db/backups.js';
import { backupsDirOf, isCorruption } from './db/health.js';
import type { RecoveryAction, RecoveryControl } from './db/recovery-routes.js';
import { DatabaseRebuild, addRecordedSince } from './db/rebuild.js';
import { lastSwap, restoreBackup, startEmpty, swapUnfinished, undoSwap, undoable, useRebuilt } from './db/swap.js';
import { startRecoveryServer } from './recovery-server.js';
import { startServerRepairing, type LaymanServer } from './server.js';
import { prepareReplacement } from './sync/replacement.js';

export interface Supervised {
  stop(): Promise<void>;
  getPort(): number;
  mode(): RecoveryControl['mode'];
}

const isSqlite = (err: unknown): boolean => String((err as { code?: unknown } | null)?.code).startsWith('SQLITE_');

/** The full server, or the recovery server, which has no database to count. */
type Running = Pick<LaymanServer, 'stop' | 'getPort'> & Partial<Pick<LaymanServer, 'recordedCounts' | 'syncKept'>>;

/**
 * Keeps one server on Layman's address: the full one, or the recovery server when the database is too
 * damaged to open. Changing the database file means stop, rename, start again, in this process: it
 * may run natively, where nothing would restart it. The server is rebuilt rather than given another
 * handle because everything in it holds `db`.
 */
export async function startSupervised({ version, onFatal }: {
  version: string;
  /** No server could be started again after a change, or the database is not in its place. */
  onFatal: (err: unknown) => void;
}): Promise<Supervised> {
  let running: Running;
  let control: RecoveryControl;
  // Not from 0: a page must tell this process's servers from those of one that was restarted.
  let instance = Date.now();
  let change: Promise<void> | null = null;
  let stopping = false;
  const stopped = new AbortController();
  const rebuild = new DatabaseRebuild(laymanDbPath());

  const controlFor = (mode: RecoveryControl['mode'], cause: unknown, actionError: string | null): RecoveryControl => ({
    mode, actionError, rebuild,
    error: cause === null ? null : (cause as Error).message,
    damaged: isCorruption(cause), missedHooks: 0,
    instance: ++instance,
    busy: () => change !== null,
    request(action, backup) {
      // Next turn, so that the reply to the request leaves before its server stops.
      change = new Promise<void>((done) => setImmediate(done))
        .then(() => apply(action, backup))
        .catch(onFatal)
        .finally(() => { change = null; });
    },
  });

  /** Start the full server. Returns why the database could not be opened, or null; throws anything else. */
  async function startFull(port: number, actionError: string | null): Promise<unknown> {
    control = controlFor('running', null, actionError);
    try {
      running = await startServerRepairing(getConfig(), { port, recovery: control });
      return null;
    } catch (err) {
      if (!isSqlite(err)) throw err;
      return err;
    }
  }

  async function startRecovery(port: number, cause: unknown, actionError: string | null): Promise<void> {
    console.error(`[db] The database cannot be opened: ${(cause as Error).message}. Open Layman in a browser to recover it. Until then nothing is recorded.`);
    control = controlFor('recovery', cause, actionError);
    running = await startRecoveryServer(getConfig, control, { port, version });
  }

  /** The change does not happen, and the server that runs goes on: the page that asked is told why. */
  function decline(why: string): void {
    control.actionError = why;
    control.instance = ++instance;
  }

  async function apply(action: RecoveryAction, backup = ''): Promise<void> {
    if (stopping) return;
    const dbPath = laymanDbPath();
    let copy = '';
    if (action === 'restore') {
      // While this server still runs: it takes seconds, and may find that the backup cannot be used.
      try {
        copy = await prepareRestore(dbPath, backup, { signal: stopped.signal });
      } catch (err) {
        console.error(`[db] ${backup} was not restored: ${(err as Error).message}`);
        return decline((err as Error).message);
      }
      if (stopping) return discardRestoreCopy(dbPath);
    }
    const rebuilt = action === 'rebuild' ? rebuild.ready() : null;
    // It is of the database that is about to go, and the copy it may be making needs this server.
    if (!rebuilt) await rebuild.cancel();
    if (action === 'rebuild' && !rebuilt) return decline('the rebuilt database is not there any more. Read the database again.');
    const port = running.getPort();
    const counts = running.recordedCounts?.() ?? null;
    const kept = running.syncKept?.() ?? null;
    let { damaged } = control;
    const wasOpen = control.mode === 'running';
    await running.stop();

    if (action === 'start-empty' || ((action === 'restore' || action === 'rebuild') && !wasOpen && existsSync(dbPath))) {
      // The file may have been mended, or locked, since the recovery server started.
      const kept = existsSync(dbPath) ? 'the database can be opened again.' : null;
      const cause = await startFull(port, kept);
      if (cause === null || !isCorruption(cause)) {
        discardRestoreCopy(dbPath);
        await rebuild.cancel();
        if (cause !== null) await startRecovery(port, cause, 'the file is not damaged, so it was left in place.');
        return;
      }
      damaged = true;
    }
    let failed: string | null = null;
    try {
      if (action === 'start-empty') startEmpty(dbPath);
      else if (action === 'restore') {
        prepareReplacement(join(backupsDirOf(dbPath), copy), { kept, complete: lastSwap(dbPath)?.op !== 'start-empty', newJournal: true });
        restoreBackup(dbPath, copy, { counts, damaged });
      } else if (rebuilt) {
        const file = join(backupsDirOf(dbPath), rebuilt.name);
        // Nothing was recorded while the recovery server ran.
        const missed = wasOpen ? addRecordedSince(file, dbPath, rebuilt.result.journalSeq) : null;
        if (missed && (missed.rows > 0 || missed.atLeast)) console.warn(`[db] ${missed.atLeast ? 'At least ' : ''}${missed.rows} change(s) recorded during the rebuild could not be read.`);
        // After that, which brings the sync cursors too. Its tokens are the ones in use already.
        prepareReplacement(file, { newJournal: true, rebuilt: true });
        useRebuilt(dbPath, rebuilt.name, { counts, missed });
      } else if (action === 'undo') {
        const back = undoable(dbPath);
        // Not into one that was set aside as damaged: nothing may write to it.
        if (kept && back?.op === 'restore' && kindOf(back.file) !== 'damaged') prepareReplacement(join(backupsDirOf(dbPath), back.file), { kept, newJournal: false });
        undoSwap(dbPath, { counts, damaged });
      }
    } catch (err) {
      failed = (err as Error).message;
      console.error(`[db] The database was not changed: ${failed}`);
      // Starting now could create a new database where the old one belongs.
      if (swapUnfinished(dbPath)) throw err;
      discardRestoreCopy(dbPath);
    }
    // Used up, or behind by what is recorded from now on.
    await rebuild.cancel();
    if (stopping) return;
    // Whatever keeps it from opening now, a lock or its permissions too, the user is there to be told.
    const cause = await startFull(port, failed);
    if (cause !== null) await startRecovery(port, cause, failed);
  }

  // At the first start only damage is for the recovery screen: a lock or a permission is for the log.
  const cause = await startFull(getConfig().port, null);
  if (cause !== null) {
    if (!isCorruption(cause)) throw cause;
    await startRecovery(getConfig().port, cause, null);
  }
  return {
    getPort: () => running.getPort(),
    mode: () => control.mode,
    async stop() {
      stopping = true;
      stopped.abort();
      await rebuild.cancel();
      if (change) await change;
      await running.stop();
    },
  };
}
