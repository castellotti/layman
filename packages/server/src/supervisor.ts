import { getConfig } from './config/config.js';
import { laymanDbPath } from './config/paths.js';
import { isCorruption } from './db/health.js';
import type { RecoveryAction, RecoveryControl } from './db/recovery-routes.js';
import { startEmpty, swapUnfinished, undoStartEmpty, type RecordedCounts } from './db/swap.js';
import { startRecoveryServer } from './recovery-server.js';
import { startServerRepairing } from './server.js';

export interface Supervised {
  stop(): Promise<void>;
  getPort(): number;
  mode(): RecoveryControl['mode'];
}

interface Running {
  stop(): Promise<void>;
  getPort(): number;
  recordedCounts?(): RecordedCounts | null;
}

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
  let instance = 0;
  let change: Promise<void> | null = null;
  let stopping = false;

  const controlFor = (mode: RecoveryControl['mode'], error: string | null, actionError: string | null): RecoveryControl => ({
    mode, error, actionError, missedHooks: 0,
    instance: ++instance,
    busy: () => change !== null,
    request(action) {
      // Next turn, so that the reply to the request leaves before its server stops.
      change = new Promise<void>((done) => setImmediate(done))
        .then(() => apply(action))
        .catch(onFatal)
        .finally(() => { change = null; });
    },
  });

  async function start(port: number, actionError: string | null): Promise<void> {
    control = controlFor('running', null, actionError);
    try {
      running = await startServerRepairing(getConfig(), { port, recovery: control });
    } catch (err) {
      if (!isCorruption(err)) throw err;
      console.error(`[db] The database cannot be opened: ${(err as Error).message}. Open Layman in a browser to recover it. Until then nothing is recorded.`);
      control = controlFor('recovery', (err as Error).message, actionError);
      running = await startRecoveryServer(getConfig, control, { port, version });
    }
  }

  async function apply(action: RecoveryAction): Promise<void> {
    if (stopping) return;
    const dbPath = laymanDbPath();
    const port = running.getPort();
    const counts = running.recordedCounts?.() ?? null;
    let failed: string | null = null;
    await running.stop();
    try {
      if (action === 'start-empty') startEmpty(dbPath);
      else if (action === 'undo') undoStartEmpty(dbPath, counts);
    } catch (err) {
      failed = (err as Error).message;
      console.error(`[db] The database was not changed: ${failed}`);
      // Starting now could create a new database where the old one belongs.
      if (swapUnfinished(dbPath)) throw err;
    }
    if (!stopping) await start(port, failed);
  }

  await start(getConfig().port, null);
  return {
    getPort: () => running.getPort(),
    mode: () => control.mode,
    async stop() {
      stopping = true;
      if (change) await change;
      await running.stop();
    },
  };
}
